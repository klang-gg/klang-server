/**
 * The catalog of detected games (docs/02, games).
 *
 * It comes from the list at GAMES_CATALOG_URL (detectable applications in Discord's format;
 * unset, there's no catalogue), reduced to what's needed for detection. It refreshes itself
 * once a week (game-jobs.ts), from the team panel, and by hand with
 * `pnpm --filter @klang/api games`. If the list doesn't answer, what was there stays. What the team pins by hand isn't overwritten (docs/02, staff
 * overrides).
 *
 * The desktop downloads it compacted, with an ETag, at most once a day
 * (`GET /api/v1/games/detectable`): here it's prepared once, compressed, and served from
 * memory until its version changes in Valkey.
 */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { and, asc, isNotNull, isNull, lt, max, schema, sql } from '@klang/db';
import {
  generate,
  reduceDiscordCatalog,
  type CompactCatalog,
  type ReducedGame,
} from '@klang/shared';

import { db } from './db.js';
import { env } from './env.js';
import type { IgdbClient } from './igdb/client.js';
import { matchCovers, type PassOptions, type CoverSummary } from './igdb/covers.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

const compress = promisify(gzip);

/** When the list was last checked, and its ETag, so as not to download it if it hasn't changed. */
const MARK = 'games:catalog';
/** Goes up with every catalog change: each API rebuilds its compact one when it sees it change. */
const VERSION = 'games:catalog:version';
/** Through here the gateway is told to forget a cover (an id, or `*` for all). */
export const COVERS_CHANNEL = 'games:covers';

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** How long Discord is waited for: the list weighs about 13 MB. */
const TIMEOUT_MS = 60 * 1000;

/** Rows per statement when saving. */
const BATCH = 500;
/** Cap on what's read from the catalog (today it's about 10,000). */
const CATALOG_CAP = 50_000;
/**
 * Below this, the response isn't the real list (an error shaped like a list, a partial
 * list) and nothing is touched: otherwise, whatever didn't come would be deleted.
 */
const MIN_GAMES = 1000;

/** Stored as JSON in Valkey. */
interface Mark {
  readonly etag: string | null;
  readonly checkedAt: number;
}

async function readMark(): Promise<Mark | null> {
  const value = await valkey.get(MARK);
  if (value === null) return null;
  try {
    return JSON.parse(value) as Mark;
  } catch {
    return null;
  }
}

async function saveMark(mark: Mark): Promise<void> {
  await valkey.set(MARK, JSON.stringify(mark));
}

/** It's stored in the task and sent to the panel (`CatalogResult`): its fields are wire. */
export interface ImportResult {
  readonly status: 'unchanged' | 'updated';
  /** How many games the list brings (only if it was updated). */
  readonly games: number;
  /** The ones that weren't there. */
  readonly added: number;
  readonly removed: number;
}

/**
 * Saves the reduced list: what's new goes in, what changed is updated, what's missing goes
 * away. What the team has edited keeps its name, aliases and executables, and what it has
 * touched (edited, pinned cover or hidden) isn't deleted even if Discord removes it.
 */
async function save(
  games: readonly ReducedGame[],
  onProgress: (done: number, total: number) => void,
): Promise<{ added: number; removed: number }> {
  const start = new Date();
  const g = schema.games;
  // Discord's, unless the team edited it: then, what's there. (In the `SET` of an
  // `ON CONFLICT`, the row already there is named by the table and the incoming one is
  // `excluded`.)
  const fromDiscord = (column: string) =>
    sql.raw(
      `CASE WHEN "games"."edited_by_staff_at" IS NULL THEN excluded."${column}" ELSE "games"."${column}" END`,
    );
  let added = 0;

  for (let from = 0; from < games.length; from += BATCH) {
    const batch = games.slice(from, from + BATCH);
    const rows = await db
      .insert(g)
      .values(
        batch.map((game) => ({
          id: generate(),
          discordId: BigInt(game.discordId),
          name: game.name,
          aliases: [...game.aliases],
          executables: [...game.executables],
          steamAppId: game.steamAppId,
          updatedAt: start,
        })),
      )
      .onConflictDoUpdate({
        target: g.discordId,
        set: {
          name: fromDiscord('name'),
          aliases: fromDiscord('aliases'),
          executables: fromDiscord('executables'),
          steamAppId: sql`excluded.steam_app_id`,
          updatedAt: start,
        },
      })
      // `xmax = 0` in what an upsert returns is the freshly inserted row (the updated one
      // carries the id of the transaction changing it): that way the new ones are counted
      // without another query. Hand-written SQL because Drizzle doesn't expose system columns.
      .returning({ isNew: sql<boolean>`(xmax = 0)` });
    added += rows.filter((row) => row.isNew).length;
    onProgress(Math.min(games.length, from + BATCH), games.length);
  }

  // What's no longer on the list. No index on `updated_at`: it's once a week over about
  // ten thousand rows, and an index would cost on each of the ten thousand writes.
  const removed = await db
    .delete(g)
    .where(
      and(
        isNotNull(g.discordId),
        lt(g.updatedAt, start),
        isNull(g.editedByStaffAt),
        isNull(g.coverByStaffAt),
        isNull(g.hiddenAt),
      ),
    )
    .returning({ id: g.id });
  return { added, removed: removed.length };
}

/**
 * Asks for the list and, if it changed, saves it. With `forceRefresh`, even if the ETag says it's
 * the same. Throws if it can't: the caller decides whether it's serious (the command, the
 * panel) or retried on the next round (the sweep). The error texts reach the team panel
 * (the task's `error`), so they stay in Spanish.
 */
export async function importCatalog({
  url = env.GAMES_CATALOG_URL,
  force: forceRefresh = false,
  minimum: minimumGames = MIN_GAMES,
  onProgress: onAdvance = () => undefined,
}: {
  url?: string;
  force?: boolean;
  minimum?: number;
  onProgress?: (done: number, total: number) => void;
} = {}): Promise<ImportResult> {
  if (url === '')
    throw new Error('There is nowhere to download the catalog from (GAMES_CATALOG_URL).');
  const mark = forceRefresh ? null : await readMark();

  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...(mark?.etag ? { 'if-none-match': mark.etag } : {}),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (response.status === 304 && mark) {
    await saveMark({ etag: mark.etag, checkedAt: Date.now() });
    return { status: 'unchanged', games: 0, added: 0, removed: 0 };
  }
  if (!response.ok) throw new Error(`The games list answered ${String(response.status)}.`);

  const games = reduceDiscordCatalog(await response.json());
  if (games.length < minimumGames) {
    throw new Error(
      `The games list has ${String(games.length)} with executables: it doesn't look like the real one.`,
    );
  }

  const { added, removed } = await save(games, onAdvance);
  await saveMark({ etag: response.headers.get('etag'), checkedAt: Date.now() });
  await catalogChanged();
  return { status: 'updated', games: games.length, added: added, removed: removed };
}

/**
 * Whether it's time to ask for the list: it hasn't been checked in a week. Without a mark
 * (empty Valkey), the catalog's date is checked, which is the last time it was saved.
 */
export async function isRefreshDue(): Promise<boolean> {
  const mark = await readMark();
  if (mark) return Date.now() - mark.checkedAt >= WEEK_MS;

  const [row] = await db.select({ latest: max(schema.games.updatedAt) }).from(schema.games);
  return !row?.latest || Date.now() - row.latest.getTime() >= WEEK_MS;
}

/**
 * The covers that are due (docs/02, game covers): what's new in the catalog,
 * what was checked four weeks ago and the own games left unchecked (or everything, or what
 * has no cover: `PassOptions`). Without IGDB keys, nothing. If nothing's due, it's one
 * query and no request to IGDB.
 */
export async function refreshCovers(
  client: IgdbClient,
  options: PassOptions = {},
): Promise<CoverSummary> {
  const summary = await matchCovers(client, options);
  if (summary.changesCatalog) {
    await catalogChanged();
    await forgetCoverInGateway('*');
  }
  return summary;
}

/**
 * The gateway keeps each catalog game's cover in memory for an hour (its covers.ts):
 * this makes it forget it in all its instances. `*`, all of them.
 */
export async function forgetCoverInGateway(gameId: bigint | '*'): Promise<void> {
  try {
    await valkey.publish(COVERS_CHANNEL, gameId.toString());
  } catch (error) {
    // Without the notice, the gateway refreshes it anyway within an hour.
    logger.warn({ err: error }, 'games: could not notify the gateway about a cover');
  }
}

// --- What the desktop downloads ---

export interface ServedCatalog {
  readonly etag: string;
  readonly json: Buffer;
  readonly gzip: Buffer;
}

/**
 * In case the version notice failed: at most ten minutes in memory without checking
 * anything else.
 */
const LIFETIME_MS = 10 * 60 * 1000;

let served: (ServedCatalog & { readonly builtAt: number; readonly version: string }) | null = null;
let preparing: Promise<ServedCatalog> | null = null;

/**
 * The catalog has changed (an import, a cover pass or the panel): bumps the version in
 * Valkey, and every API rebuilds its compact one on the next request. The ETag comes from
 * the content, so the desktop downloads it again.
 */
export async function catalogChanged(): Promise<void> {
  served = null;
  try {
    await valkey.incr(VERSION);
  } catch (error) {
    logger.warn({ err: error }, 'games: could not bump the catalog version');
  }
}

async function catalogVersion(): Promise<string> {
  try {
    return (await valkey.get(VERSION)) ?? '0';
  } catch {
    return served?.version ?? '0';
  }
}

async function buildCompact(version: string): Promise<ServedCatalog> {
  const rows = await db
    .select({
      id: schema.games.id,
      name: schema.games.name,
      executables: schema.games.executables,
      cover: schema.games.igdbCover,
    })
    .from(schema.games)
    // What the team hid isn't detected (docs/02, staff overrides).
    .where(isNull(schema.games.hiddenAt))
    .orderBy(asc(schema.games.id))
    .limit(CATALOG_CAP);

  const body: CompactCatalog = {
    games: rows.map((row) => ({
      id: row.id.toString(),
      name: row.name,
      executables: row.executables,
      // Only if it has one: it's the only thing that grows the catalog (docs/02, game covers).
      ...(row.cover === null ? {} : { cover: row.cover }),
    })),
  };
  const json = Buffer.from(JSON.stringify(body));
  const etag = `"${createHash('sha256').update(json).digest('base64url').slice(0, 32)}"`;
  // Compressed once and off the main thread: it's a few hundred KB.
  const compressed = await compress(json, { level: 9 });
  served = { etag, json, gzip: compressed, builtAt: Date.now(), version };
  return served;
}

/**
 * The catalog ready to serve: from memory if its version hasn't changed, or prepared only
 * once even if many ask for it. Checking the version is one Valkey GET per request, and
 * it's asked for at most 20 times per hour per user.
 */
export async function compactCatalog(): Promise<ServedCatalog> {
  const version = await catalogVersion();
  if (served?.version === version && Date.now() - served.builtAt < LIFETIME_MS) {
    return served;
  }
  preparing ??= buildCompact(version).finally(() => {
    preparing = null;
  });
  return preparing;
}

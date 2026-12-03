/**
 * The covers of the catalog and of own games (docs/02, game covers).
 *
 * A pass (`matchCovers`) runs in the catalog's weekly sweep, with its lock, and by
 * hand with `pnpm --filter @klang/api games -- --covers`. It only checks what's due:
 * what has never been checked and what was checked more than four weeks ago (with a cover
 * or without: IGDB changes covers and deletes the old ones after 30 days).
 *
 * - What already has an IGDB id is refreshed by the id, 500 at a time.
 * - What doesn't is matched (match.ts): by the Discord id in `external_games`, if IGDB
 *   ever has that source (in October 2026 it doesn't); by the Steam one; and by the name
 *   and the aliases. Measured with the real IGDB: the whole catalog (10,458), 146 requests
 *   and 46 s, 93 % with a cover.
 *
 * The games each user adds without being in the catalog are searched by their name when
 * saving them (`findOwnGameCover`), with a cap, and the ones left unchecked are picked
 * up by the pass.
 */
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, schema, sql } from '@klang/db';
import { igdbImageIdSchema, type IgdbCandidate } from '@klang/shared';
import { z } from 'zod';

import { db } from '../db.js';
import { logger } from '../logger.js';

import { apicalypseString, type IgdbClient } from './client.js';
import { pickBySource, pickByName, searchNames, type IgdbMatch, type IgdbGame } from './match.js';

/** How often a game is checked again, whether it was found or not. */
export const RECHECK_EVERY_MS = 28 * 24 * 60 * 60 * 1000;
/** The most IGDB returns per request. */
const LIMIT = 500;
/** Ids per request in `external_games`: an id can show up in several rows. */
const IDS_PER_REQUEST = 250;
/** Names per request: with their namesakes, they don't reach 500 results. */
const NAMES_PER_REQUEST = 50;
/** Rows per transaction when saving. */
const ROWS_PER_BATCH = 500;
/** Cap on what's checked in one pass (the whole catalog is about 10,500). */
const GAMES_CAP = 50_000;
const OWN_GAMES_CAP = 5_000;

// --- What IGDB answers ---

const coverSchema = z.object({ image_id: z.string().optional() });
const gameSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().optional(),
  game_type: z.number().int().optional(),
  version_parent: z.number().int().optional(),
  parent_game: z.number().int().optional(),
  platforms: z.array(z.number().int()).optional(),
  total_rating_count: z.number().optional(),
  cover: z.union([z.number(), coverSchema]).optional(),
});
const externalSchema = z.object({
  uid: z.string().optional(),
  game: z.union([z.number(), gameSchema]).optional(),
});
const alternativeSchema = z.object({
  name: z.string().optional(),
  game: z.union([z.number(), gameSchema]).optional(),
});
const sourceSchema = z.object({ id: z.number().int(), name: z.string().optional() });

/** What's asked of each game: what's needed to decide and its cover. */
const GAME_FIELDS = [
  'name',
  'game_type',
  'version_parent',
  'parent_game',
  'platforms',
  'total_rating_count',
  'cover.image_id',
];
const withPrefix = (prefix: string): string =>
  GAME_FIELDS.map((field) => `${prefix}.${field}`).join(',');

function toGame(raw: unknown, alternative?: string): IgdbGame | null {
  const game = gameSchema.safeParse(raw);
  if (!game.success) return null;
  const image = typeof game.data.cover === 'object' ? (game.data.cover.image_id ?? null) : null;
  return {
    id: game.data.id,
    name: game.data.name ?? '',
    alternativeNames: alternative === undefined ? [] : [alternative],
    gameType: game.data.game_type ?? null,
    versionOf: game.data.version_parent ?? null,
    parentGame: game.data.parent_game ?? null,
    platforms: game.data.platforms ?? null,
    ratingCount: game.data.total_rating_count ?? 0,
    // Only what's shaped like an `image_id`: a URL is built with it.
    cover: image !== null && igdbImageIdSchema.safeParse(image).success ? image : null,
  };
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let from = 0; from < list.length; from += size) {
    out.push(list.slice(from, from + size));
  }
  return out;
}

function warnIfFull(endpoint: string, rows: number): void {
  if (rows >= LIMIT) {
    logger.warn({ endpoint }, 'igdb: a query reached 500 results; something may be missing');
  }
}

// --- Queries ---

/** The Discord and Steam source ids in `external_game_sources` (by their name). */
export async function externalSources(
  client: IgdbClient,
): Promise<{ discord: number | null; steam: number | null }> {
  const rows = await client.query('external_game_sources', `fields name; limit ${String(LIMIT)};`);
  const sources = rows.flatMap((row) => {
    const source = sourceSchema.safeParse(row);
    return source.success ? [source.data] : [];
  });
  const idOf = (name: RegExp): number | null =>
    sources.find((s) => name.test((s.name ?? '').trim()))?.id ?? null;
  // Steam has always been 1 (the old `category`); in case the name changes.
  return { discord: idOf(/^discord$/i), steam: idOf(/^steam$/i) ?? 1 };
}

/** By another store's ids: for each id, the IGDB game it matches (or none). */
export async function searchBySource(
  client: IgdbClient,
  source: number,
  uids: readonly string[],
): Promise<Map<string, IgdbMatch>> {
  const byUid = new Map<string, IgdbGame[]>();
  const responses = await inParallel(chunks([...new Set(uids)], IDS_PER_REQUEST), (batch) =>
    client.query(
      'external_games',
      `fields uid,game,${withPrefix('game')}; where external_game_source = ${String(source)} & uid = (${batch.map(apicalypseString).join(',')}); limit ${String(LIMIT)};`,
    ),
  );
  for (const rows of responses) {
    warnIfFull('external_games', rows.length);
    for (const row of rows) {
      const external = externalSchema.safeParse(row);
      if (!external.success || external.data.uid === undefined) continue;
      const game = toGame(external.data.game);
      if (game) byUid.set(external.data.uid, [...(byUid.get(external.data.uid) ?? []), game]);
    }
  }
  const out = new Map<string, IgdbMatch>();
  for (const [uid, candidates] of byUid) {
    const chosen = pickBySource(candidates);
    if (chosen) out.set(uid, chosen);
  }
  return out;
}

/**
 * The forms of a name that are asked for. In Apicalypse, `name = ("x", …)` is case
 * sensitive and `name ~ "x"` isn't, but `~` is ten times slower (measured: 5.8 s versus
 * 0.5 s with 50 names), so `=` is asked with the name as is and in title case: "VALORANT"
 * finds "Valorant". What arrives is compared normalized here.
 */
export function nameVariants(name: string): string[] {
  const asIs = name.trim();
  const title = asIs
    .toLowerCase()
    .replace(
      /(^|[\s:(/-])(\p{L})/gu,
      (_whole, before: string, letter: string) => before + letter.toUpperCase(),
    );
  return [...new Set([asIs, title])];
}

function queryByName(
  client: IgdbClient,
  endpoint: string,
  fields: string,
  names: readonly string[],
): Promise<unknown[]> {
  const list = [...new Set(names.flatMap(nameVariants))].map(apicalypseString).join(',');
  return client.query(
    endpoint,
    `fields ${fields}; where name = (${list}); limit ${String(LIMIT)};`,
  );
}

/**
 * The batches at once: the client already allows at most 4 open and 4 per second, so the
 * sweep goes at IGDB's pace and not at its latency's.
 */
function inParallel<T, R>(batches: readonly T[], task: (batch: T) => Promise<R>): Promise<R[]> {
  return Promise.all(batches.map(task));
}

/**
 * The IGDB games named like that, by their name or by an alternative one. They come merged
 * by id, with the alternatives that matched.
 */
export async function searchByNames(
  client: IgdbClient,
  names: readonly string[],
): Promise<IgdbGame[]> {
  const byId = new Map<number, IgdbGame>();
  const merge = (game: IgdbGame): void => {
    const previous = byId.get(game.id);
    byId.set(
      game.id,
      previous
        ? {
            ...previous,
            name: previous.name || game.name,
            alternativeNames: [...previous.alternativeNames, ...game.alternativeNames],
          }
        : game,
    );
  };

  const responses = await inParallel(chunks([...new Set(names)], NAMES_PER_REQUEST), (batch) =>
    Promise.all([
      queryByName(client, 'games', GAME_FIELDS.join(','), batch),
      queryByName(client, 'alternative_names', `name,game,${withPrefix('game')}`, batch),
    ]),
  );
  for (const [games, alternatives] of responses) {
    warnIfFull('games', games.length);
    for (const row of games) {
      const game = toGame(row);
      if (game) merge(game);
    }
    warnIfFull('alternative_names', alternatives.length);
    for (const row of alternatives) {
      const alternative = alternativeSchema.safeParse(row);
      if (!alternative.success || alternative.data.name === undefined) continue;
      const game = toGame(alternative.data.game, alternative.data.name);
      if (game) merge(game);
    }
  }
  return [...byId.values()];
}

/** Today's cover of games already matched: by their id, 500 at a time. */
export async function coversById(
  client: IgdbClient,
  ids: readonly number[],
): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  const responses = await inParallel(chunks([...new Set(ids)], LIMIT), (batch) =>
    client.query(
      'games',
      `fields cover.image_id; where id = (${batch.join(',')}); limit ${String(LIMIT)};`,
    ),
  );
  for (const rows of responses) {
    for (const row of rows) {
      const game = toGame(row);
      if (game) out.set(game.id, game.cover);
    }
  }
  return out;
}

// --- The pass ---

export interface CoverSummary {
  /** Catalog games checked in this pass. */
  readonly checked: number;
  readonly byDiscord: number;
  readonly bySteam: number;
  readonly byName: number;
  /** The ones already matched and checked again by their id. */
  readonly refreshed: number;
  readonly notFound: number;
  /** How many of the catalog have a cover at the end. */
  readonly withCover: number;
  /** Own games (without `game_id`) checked, and the ones that came out with a cover. */
  readonly ownGames: number;
  readonly ownGamesWithCover: number;
  readonly requests: number;
  readonly ms: number;
  /** Whether any catalog cover changed (the desktop's compact one is rebuilt). */
  readonly changesCatalog: boolean;
}

interface Pending {
  readonly id: bigint;
  readonly discordId: bigint | null;
  readonly steamAppId: number | null;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly igdbId: number | null;
  readonly igdbCover: string | null;
  /** The team pinned the cover: it's refreshed by its id, never matched again. */
  readonly coverByStaffAt: Date | null;
}

/**
 * What a pass checks. By default, what's due (never checked or checked four weeks ago);
 * `todos`, everything; `missingOnly`, what has no cover even if checked recently (the panel's
 * "Find missing covers" button).
 */
export interface PassOptions {
  readonly all?: boolean;
  readonly missingOnly?: boolean;
  readonly now?: Date;
  /** How many done and out of how many, so the panel shows the progress. */
  readonly onProgress?: (done: number, total: number) => void;
  /**
   * Only for the tests: the pass checks only these catalog games and these own ones (by
   * their id), and nothing else from the database. The tests run with a fake IGDB against
   * the development database: without this, they recorded the developer's real games as
   * checked (and without a cover), which lost it after four weeks.
   */
  readonly onlyThese?: { readonly games: readonly bigint[]; readonly ownGames: readonly bigint[] };
}

/** Matches a list of our games by name, in batches. */
async function matchByName<
  T extends { readonly name: string; readonly aliases: readonly string[] },
>(
  client: IgdbClient,
  games: readonly T[],
  onBatchDone: (count: number) => void = () => undefined,
): Promise<Map<T, IgdbMatch>> {
  const out = new Map<T, IgdbMatch>();
  // In batches of games, not of names: a batch's candidates are only compared with that
  // batch's games, and memory doesn't grow with the catalog.
  await inParallel(chunks(games, NAMES_PER_REQUEST / 2), async (batch) => {
    const names = batch.flatMap((game) => searchNames(game.name, game.aliases));
    if (names.length === 0) {
      onBatchDone(batch.length);
      return;
    }
    const candidates = await searchByNames(client, names);
    onBatchDone(batch.length);
    for (const game of batch) {
      const chosen = pickByName(game, candidates);
      if (chosen) out.set(game, chosen);
    }
  });
  return out;
}

async function saveGames(
  results: readonly { id: bigint; igdbId: number | null; cover: string | null }[],
  now: Date,
): Promise<void> {
  // What the team pins while the pass runs wins: a row with a cover pinned by hand is only
  // touched if it still has the same id (the refresh by id).
  const notPinned = isNull(schema.games.coverByStaffAt);
  const withNothing = results.filter((r) => r.igdbId === null).map((r) => r.id);
  for (const batch of chunks(withNothing, ROWS_PER_BATCH)) {
    await db
      .update(schema.games)
      .set({ igdbId: null, igdbCover: null, igdbCheckedAt: now })
      .where(and(inArray(schema.games.id, batch), notPinned));
  }
  // One statement per row: each one with its own values. Inside one transaction per batch,
  // it's a few milliseconds per thousand.
  for (const batch of chunks(
    results.filter((r) => r.igdbId !== null),
    ROWS_PER_BATCH,
  )) {
    await db.transaction(async (tx) => {
      for (const row of batch) {
        await tx
          .update(schema.games)
          .set({ igdbId: row.igdbId, igdbCover: row.cover, igdbCheckedAt: now })
          .where(
            and(
              eq(schema.games.id, row.id),
              or(notPinned, eq(schema.games.igdbId, row.igdbId ?? 0)),
            ),
          );
      }
    });
  }
}

/** Which catalog games a pass checks (see `PassOptions`). */
function pendingInCatalog(
  { all, missingOnly }: { all: boolean; missingOnly: boolean },
  cutoff: Date,
) {
  // What the team left without a cover on purpose is never searched.
  const searchable = or(isNull(schema.games.coverByStaffAt), isNotNull(schema.games.igdbId));
  if (all) return searchable;
  if (missingOnly) {
    return and(isNull(schema.games.igdbCover), isNull(schema.games.coverByStaffAt));
  }
  return and(
    searchable,
    or(isNull(schema.games.igdbCheckedAt), lt(schema.games.igdbCheckedAt, cutoff)),
  );
}

/** The pass over the catalog (`games`). */
async function passOverCatalog(
  client: IgdbClient,
  {
    all,
    missingOnly,
    now,
    onProgress,
    onlyThese,
  }: {
    all: boolean;
    missingOnly: boolean;
    now: Date;
    onProgress: (done: number, total: number) => void;
    onlyThese: PassOptions['onlyThese'];
  },
): Promise<Omit<CoverSummary, 'ownGames' | 'ownGamesWithCover' | 'requests' | 'ms'>> {
  const cutoff = new Date(now.getTime() - RECHECK_EVERY_MS);
  // No index on `igdb_checked_at`: it's once a week over about ten thousand rows, like the
  // catalog's delete by `updated_at`.
  const pending: Pending[] =
    onlyThese?.games.length === 0
      ? []
      : await db
          .select({
            id: schema.games.id,
            discordId: schema.games.discordId,
            steamAppId: schema.games.steamAppId,
            name: schema.games.name,
            aliases: schema.games.aliases,
            igdbId: schema.games.igdbId,
            igdbCover: schema.games.igdbCover,
            coverByStaffAt: schema.games.coverByStaffAt,
          })
          .from(schema.games)
          .where(
            and(
              pendingInCatalog({ all, missingOnly }, cutoff),
              onlyThese ? inArray(schema.games.id, [...onlyThese.games]) : undefined,
            ),
          )
          .orderBy(asc(schema.games.id))
          .limit(GAMES_CAP);

  const total = pending.length;
  let doneSoFar = 0;
  const advance = (count: number): void => {
    doneSoFar = Math.min(total, doneSoFar + count);
    onProgress(doneSoFar, total);
  };
  onProgress(0, total);

  const results: { id: bigint; igdbId: number | null; cover: string | null }[] = [];
  let changed = false;

  // 1. The ones already matched: their cover today, by the id.
  const withId = pending.filter((p) => p.igdbId !== null);
  const today = await coversById(
    client,
    withId.map((p) => p.igdbId ?? 0),
  );
  for (const game of withId) {
    const igdbId = game.igdbId ?? 0;
    if (!today.has(igdbId)) {
      // If IGDB no longer has it, it's matched again from scratch; unless the team pinned
      // it: that stays as it is, and it's recorded as checked.
      if (game.coverByStaffAt !== null) {
        results.push({ id: game.id, igdbId, cover: game.igdbCover });
      }
      continue;
    }
    const cover = today.get(igdbId) ?? null;
    changed ||= cover !== game.igdbCover;
    results.push({ id: game.id, igdbId, cover });
  }
  advance(results.length);

  // 2. The rest: Discord, Steam and the name, in that order.
  const done = new Set(results.map((r) => r.id));
  let left = pending.filter((p) => !done.has(p.id));
  const sources = left.length > 0 ? await externalSources(client) : { discord: null, steam: null };
  const counts = { byDiscord: 0, bySteam: 0, byName: 0 };

  const record = (game: Pending, chosen: IgdbMatch, how: keyof typeof counts): void => {
    results.push({ id: game.id, igdbId: chosen.igdbId, cover: chosen.cover });
    changed ||= chosen.cover !== game.igdbCover;
    counts[how] += 1;
  };

  if (sources.discord !== null) {
    const withDiscord = left.filter((p) => p.discordId !== null);
    const found = await searchBySource(
      client,
      sources.discord,
      withDiscord.map((p) => String(p.discordId)),
    );
    for (const game of withDiscord) {
      const chosen = found.get(String(game.discordId));
      if (chosen) record(game, chosen, 'byDiscord');
    }
    left = left.filter((p) => !found.has(String(p.discordId)));
    advance(counts.byDiscord);
  }

  if (sources.steam !== null) {
    const withSteam = left.filter((p) => p.steamAppId !== null);
    const found = await searchBySource(
      client,
      sources.steam,
      withSteam.map((p) => String(p.steamAppId)),
    );
    for (const game of withSteam) {
      const chosen = found.get(String(game.steamAppId));
      if (chosen) record(game, chosen, 'bySteam');
    }
    left = left.filter((p) => p.steamAppId === null || !found.has(String(p.steamAppId)));
    advance(counts.bySteam);
  }

  const byName = await matchByName(client, left, advance);
  for (const game of left) {
    const chosen = byName.get(game);
    if (chosen) record(game, chosen, 'byName');
    else {
      changed ||= game.igdbCover !== null;
      results.push({ id: game.id, igdbId: null, cover: null });
    }
  }

  await saveGames(results, now);

  const [withCover] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.games)
    .where(isNotNull(schema.games.igdbCover));
  return {
    checked: pending.length,
    byDiscord: counts.byDiscord,
    bySteam: counts.bySteam,
    byName: counts.byName,
    refreshed: withId.length,
    notFound: results.filter((r) => r.igdbId === null).length,
    withCover: withCover?.n ?? 0,
    changesCatalog: changed,
  };
}

/** Own games that aren't in the catalog: by id if already matched; otherwise, by name. */
async function passOverOwnGames(
  client: IgdbClient,
  {
    all,
    missingOnly,
    now,
    onlyThese,
  }: {
    all: boolean;
    missingOnly: boolean;
    now: Date;
    onlyThese: PassOptions['onlyThese'];
  },
): Promise<Pick<CoverSummary, 'ownGames' | 'ownGamesWithCover'>> {
  const cutoff = new Date(now.getTime() - RECHECK_EVERY_MS);
  if (onlyThese?.ownGames.length === 0) return { ownGames: 0, ownGamesWithCover: 0 };
  // By the partial index `user_games_igdb_pending_idx` (game_id IS NULL).
  const pending = await db
    .select({
      id: schema.userGames.id,
      name: schema.userGames.name,
      igdbId: schema.userGames.igdbId,
    })
    .from(schema.userGames)
    .where(
      and(
        isNull(schema.userGames.gameId),
        all
          ? undefined
          : missingOnly
            ? isNull(schema.userGames.igdbCover)
            : or(
                isNull(schema.userGames.igdbCheckedAt),
                lt(schema.userGames.igdbCheckedAt, cutoff),
              ),
        onlyThese ? inArray(schema.userGames.id, [...onlyThese.ownGames]) : undefined,
      ),
    )
    // The never-checked first; then, the ones checked longest ago.
    .orderBy(sql`${schema.userGames.igdbCheckedAt} ASC NULLS FIRST`)
    .limit(OWN_GAMES_CAP);
  if (pending.length === 0) return { ownGames: 0, ownGamesWithCover: 0 };

  const withId = pending.filter((p) => p.igdbId !== null);
  const today = await coversById(
    client,
    withId.map((p) => p.igdbId ?? 0),
  );
  const byName = await matchByName(
    client,
    pending
      .filter((p) => p.igdbId === null || !today.has(p.igdbId))
      .map((p) => ({ ...p, aliases: [] as string[] })),
  );
  const chosenById = new Map<bigint, IgdbMatch>();
  for (const [game, chosen] of byName) chosenById.set(game.id, chosen);
  for (const game of withId) {
    if (game.igdbId !== null && today.has(game.igdbId)) {
      chosenById.set(game.id, { igdbId: game.igdbId, cover: today.get(game.igdbId) ?? null });
    }
  }

  let withCover = 0;
  for (const batch of chunks(pending, ROWS_PER_BATCH)) {
    await db.transaction(async (tx) => {
      for (const game of batch) {
        const chosen = chosenById.get(game.id);
        if (chosen?.cover) withCover += 1;
        await tx
          .update(schema.userGames)
          .set({
            igdbId: chosen?.igdbId ?? null,
            igdbCover: chosen?.cover ?? null,
            igdbCheckedAt: now,
          })
          .where(and(eq(schema.userGames.id, game.id), isNull(schema.userGames.gameId)));
      }
    });
  }
  return { ownGames: pending.length, ownGamesWithCover: withCover };
}

/**
 * A whole pass: the catalog and the own games (see `PassOptions`). What the team
 * pinned by hand isn't matched again. Throws if IGDB fails: the caller decides.
 */
export async function matchCovers(
  client: IgdbClient,
  {
    all = false,
    missingOnly = false,
    now = new Date(),
    onProgress = () => undefined,
    onlyThese,
  }: PassOptions = {},
): Promise<CoverSummary> {
  const startedAt = Date.now();
  const requestsBefore = client.requestCount();
  const catalog = await passOverCatalog(client, {
    all,
    missingOnly,
    now,
    onProgress,
    onlyThese,
  });
  const own = await passOverOwnGames(client, { all, missingOnly, now, onlyThese });
  return {
    ...catalog,
    ...own,
    requests: client.requestCount() - requestsBefore,
    ms: Date.now() - startedAt,
  };
}

/** The IGDB game named like that (by its name or an alternative one), if it isn't doubtful. */
export async function searchOneName(client: IgdbClient, name: string): Promise<IgdbMatch | null> {
  const names = searchNames(name);
  if (names.length === 0) return null;
  return pickByName({ name }, await searchByNames(client, names));
}

// --- What the team panel asks for ---

const platformSchema = z.union([
  z.number(),
  z.object({ abbreviation: z.string().optional(), name: z.string().optional() }),
]);
const candidateSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().optional(),
  first_release_date: z.number().optional(),
  platforms: z.array(platformSchema).optional(),
  cover: z.union([z.number(), coverSchema]).optional(),
});
const CANDIDATE_FIELDS =
  'name,first_release_date,platforms.abbreviation,platforms.name,cover.image_id';
/** The ones shown when searching: plenty to find the right one. */
const CANDIDATES = 20;

function toCandidate(raw: unknown): IgdbCandidate | null {
  const game = candidateSchema.safeParse(raw);
  if (!game.success) return null;
  const image = typeof game.data.cover === 'object' ? (game.data.cover.image_id ?? null) : null;
  return {
    igdbId: game.data.id,
    name: game.data.name ?? '',
    cover: image !== null && igdbImageIdSchema.safeParse(image).success ? image : null,
    year:
      game.data.first_release_date === undefined
        ? null
        : new Date(game.data.first_release_date * 1000).getUTCFullYear(),
    platforms: (game.data.platforms ?? []).flatMap((p) => {
      if (typeof p === 'number') return [];
      const name = p.abbreviation ?? p.name ?? '';
      return name === '' ? [] : [name];
    }),
  };
}

/**
 * The IGDB games that may be this one, so the team picks its cover: the ones named exactly
 * like that first, and then whatever IGDB's search finds (`search`, which orders on its
 * own and doesn't accept `sort`).
 */
export async function searchCandidates(client: IgdbClient, name: string): Promise<IgdbCandidate[]> {
  const [exact, searched] = await Promise.all([
    queryByName(client, 'games', CANDIDATE_FIELDS, [name]),
    client.query(
      'games',
      `search ${apicalypseString(name)}; fields ${CANDIDATE_FIELDS}; limit ${String(CANDIDATES)};`,
    ),
  ]);
  const byId = new Map<number, IgdbCandidate>();
  for (const row of [...exact, ...searched]) {
    const candidate = toCandidate(row);
    if (candidate && !byId.has(candidate.igdbId)) byId.set(candidate.igdbId, candidate);
  }
  return [...byId.values()].slice(0, CANDIDATES);
}

/** An IGDB game by its id (the one the team pins by hand), or null if it doesn't exist. */
export async function igdbGameById(
  client: IgdbClient,
  igdbId: number,
): Promise<IgdbCandidate | null> {
  const [row] = await client.query(
    'games',
    `fields ${CANDIDATE_FIELDS}; where id = (${String(igdbId)}); limit 1;`,
  );
  return row === undefined ? null : toCandidate(row);
}

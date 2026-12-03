/**
 * IGDB in the API (docs/02, game covers): the client with the environment's
 * keys (or none, if they're missing: then nothing is searched and everything goes on with
 * the gamepad icon) and the search for the games each user adds.
 */
import { and, eq, isNull, schema } from '@klang/db';
import type { Valkey } from 'iovalkey';

import { db } from '../db.js';
import { env } from '../env.js';
import { logger } from '../logger.js';
import { valkey } from '../valkey.js';

import { createIgdbClient, type Store, type IgdbClient } from './client.js';
import { searchOneName } from './covers.js';
import { isAmbiguous, normalizeName, type IgdbMatch } from './match.js';

export function valkeyStore(connection: Valkey): Store {
  return {
    read: (key) => connection.get(key),
    write: async (key, value, ms) => {
      await connection.set(key, value, 'PX', Math.max(1, Math.round(ms)));
    },
    acquire: async (key, ms) => (await connection.set(key, '1', 'PX', ms, 'NX')) === 'OK',
    release: async (key) => {
      await connection.del(key);
    },
    increment: async (key, ms) => {
      const [[, value] = [null, 0]] =
        (await connection.multi().incr(key).pexpire(key, ms, 'NX').exec()) ?? [];
      return Number(value);
    },
  };
}

/**
 * Only for the tests: the same store with the keys under a prefix. The tests run against
 * the development Valkey, where the developer's API uses the same keys (`igdb:token` and
 * the rate ones): without a prefix, each one took the other's token and the test kept
 * waiting for the fake IGDB.
 */
export function prefixedStore(base: Store, prefix: string): Store {
  return {
    read: (key) => base.read(prefix + key),
    write: (key, value, ms) => base.write(prefix + key, value, ms),
    acquire: (key, ms) => base.acquire(prefix + key, ms),
    release: (key) => base.release(prefix + key),
    increment: (key, ms) => base.increment(prefix + key, ms),
  };
}

export const store = valkeyStore(valkey);

/** The IGDB client, or null if the keys are missing (`IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET`). */
export function clientFromEnv(
  options: { apiUrl?: string; tokenUrl?: string } = {},
): IgdbClient | null {
  if (env.IGDB_CLIENT_ID === undefined || env.IGDB_CLIENT_SECRET === undefined) return null;
  return createIgdbClient({
    clientId: env.IGDB_CLIENT_ID,
    clientSecret: env.IGDB_CLIENT_SECRET,
    store,
    ...(env.IGDB_API_URL === undefined ? {} : { apiUrl: env.IGDB_API_URL }),
    ...(env.IGDB_TOKEN_URL === undefined ? {} : { tokenUrl: env.IGDB_TOKEN_URL }),
    ...options,
  });
}

let shared: IgdbClient | null | undefined;

/** The API's one, one per process (it shares the open-requests semaphore). */
export function igdb(): IgdbClient | null {
  // With `undefined`, the environment's; `null` (no keys, or set by a test) stays.
  if (shared === undefined) shared = clientFromEnv();
  return shared;
}

/** For the tests: another client (a fake IGDB), or back to the environment's with undefined. */
export function setIgdbClient(client: IgdbClient | null | undefined): void {
  shared = client;
}

// --- The games each user adds ---

/** Searches per hour across all APIs; whatever goes over is picked up by the sweep. */
const SEARCHES_PER_HOUR = 300;
/** How long what was found (or not) for a name is remembered. */
const REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;
/** At once and queued, per process. Whatever doesn't fit, to the sweep. */
const CONCURRENCY = 2;
const QUEUE_SIZE = 50;

const nameKey = (normalized: string): string => `igdb:name:v1:${normalized}`;

/**
 * Looks for an own game's cover by its name and saves it in its row. Returns whether it
 * found one. What was already searched (the same name, from another user) comes from
 * Valkey; if it goes over the per-hour cap, it's left unchecked for the sweep.
 */
export async function findOwnGameCover(
  client: IgdbClient,
  game: { readonly id: bigint; readonly userId: bigint; readonly name: string },
): Promise<boolean> {
  const normalized = normalizeName(game.name);
  let chosen: IgdbMatch | null = null;

  if (normalized !== '' && !isAmbiguous(normalized)) {
    const remembered = await valkey.get(nameKey(normalized));
    if (remembered !== null) {
      chosen = JSON.parse(remembered) as IgdbMatch | null;
    } else {
      const hour = Math.floor(Date.now() / 3_600_000);
      if ((await store.increment(`igdb:searches:${String(hour)}`, 3_600_000)) > SEARCHES_PER_HOUR) {
        return false;
      }
      chosen = await searchOneName(client, game.name);
      await valkey.set(nameKey(normalized), JSON.stringify(chosen), 'PX', REMEMBER_MS);
    }
  }

  // Only if it's still as it was: they may have renamed or removed it while searching.
  const [row] = await db
    .update(schema.userGames)
    .set({
      igdbId: chosen?.igdbId ?? null,
      igdbCover: chosen?.cover ?? null,
      igdbCheckedAt: new Date(),
    })
    .where(
      and(
        eq(schema.userGames.id, game.id),
        eq(schema.userGames.userId, game.userId),
        eq(schema.userGames.name, game.name),
        isNull(schema.userGames.gameId),
      ),
    )
    .returning({ id: schema.userGames.id });
  return row !== undefined && (chosen?.cover ?? null) !== null;
}

let running = 0;
const queue: (() => Promise<void>)[] = [];

function next(): void {
  while (running < CONCURRENCY && queue.length > 0) {
    const task = queue.shift();
    if (!task) return;
    running += 1;
    void task().finally(() => {
      running -= 1;
      next();
    });
  }
}

/**
 * The same, in the background: the API's response doesn't wait for IGDB. If it finds it,
 * it calls `onFound` (which notifies through the gateway with the new list). Without
 * keys, nothing.
 */
export function findOwnGameCoverInBackground(
  game: { readonly id: bigint; readonly userId: bigint; readonly name: string },
  onFound: () => Promise<void>,
): void {
  const client = igdb();
  if (!client || queue.length >= QUEUE_SIZE) return;
  queue.push(async () => {
    try {
      if (await findOwnGameCover(client, game)) await onFound();
    } catch (error) {
      logger.warn({ err: error }, "igdb: could not look for an own game's cover");
    }
  });
  next();
}

/** For the tests: waits until no background search is left. */
export async function waitForBackgroundSearches(): Promise<void> {
  while (running > 0 || queue.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

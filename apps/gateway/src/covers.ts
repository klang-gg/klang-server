/**
 * The cover of the game someone has open (docs/03, games). The gateway sets it, not the
 * client: the desktop says which game it is and the cover is looked up here, so nobody can
 * hang whatever image they like on themselves.
 *
 * - A catalogue one (`gameId`): `games.igdb_cover`, by primary key. In memory for an hour:
 *   many people play the same thing, and the cover changes at most once a month. If the
 *   staff changes it (or a covers pass does), the API notifies on `games:covers` and it's
 *   forgotten at once on every instance.
 * - A custom one (no `gameId`): that person's one with that name in `user_games`, by the
 *   `(user_id, executable)` index (at most 100 rows). No memory: it belongs to one person.
 *
 * It's only looked up when the game changes (op 3), never per heartbeat. If the database
 * fails, it goes out without a cover: the game is fanned out anyway.
 */
import { and, eq, isNull, schema } from '@klang/db';
import type { ClientActivity } from '@klang/protocol';

import { db } from './db.js';
import { logger } from './logger.js';
import { subscriber } from './valkey.js';

/** The channel the API notifies on: the id of a catalogue game, or `*` for all of them. */
export const COVERS_CHANNEL = 'games:covers';

const TTL_MS = 60 * 60 * 1000;
const CAP = 5000;
const catalogue = new Map<string, { readonly cover: string | null; readonly until: number }>();

async function catalogueCover(gameId: string): Promise<string | null> {
  const remembered = catalogue.get(gameId);
  if (remembered && remembered.until > Date.now()) return remembered.cover;

  const [row] = await db
    .select({ cover: schema.games.igdbCover })
    .from(schema.games)
    .where(eq(schema.games.id, BigInt(gameId)))
    .limit(1);
  const cover = row?.cover ?? null;
  // A simple cap: when full, it's emptied. It's a few KB and refills on its own.
  if (catalogue.size >= CAP) catalogue.clear();
  catalogue.set(gameId, { cover, until: Date.now() + TTL_MS });
  return cover;
}

async function customCover(userId: bigint, name: string): Promise<string | null> {
  const [row] = await db
    .select({ cover: schema.userGames.igdbCover })
    .from(schema.userGames)
    .where(
      and(
        eq(schema.userGames.userId, userId),
        eq(schema.userGames.name, name),
        isNull(schema.userGames.gameId),
      ),
    )
    .limit(1);
  return row?.cover ?? null;
}

export async function coverOf(userId: bigint, activity: ClientActivity): Promise<string | null> {
  try {
    return activity.gameId === null
      ? await customCover(userId, activity.name)
      : await catalogueCover(activity.gameId);
  } catch (error) {
    logger.warn({ err: error }, 'could not read the cover of a game');
    return null;
  }
}

/** Forgets the cover of a catalogue game (or all of them, with `*`). */
export function forgetCover(gameId: string): void {
  if (gameId === '*') catalogue.clear();
  else catalogue.delete(gameId);
}

/** Listens to the API's notices: each instance has its own memory. */
export async function listenForCovers(): Promise<void> {
  await subscriber.subscribe(COVERS_CHANNEL);
  subscriber.on('message', (channel: string, raw: string) => {
    if (channel === COVERS_CHANNEL) forgetCover(raw);
  });
}

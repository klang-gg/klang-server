/**
 * Record what someone has played when a game session ends (docs/02, `user_recent_games`).
 *
 * The gateway does it because it's the one that sees every game start and end, also when
 * the connection drops; the API never sees the activity. It goes **after** publishing the
 * presence and without awaiting it: it's a Postgres write nobody is in a hurry for, and if
 * it fails it's logged and that's it. The presence doesn't notice.
 */
import { recordRecentGame } from '@klang/db';
import type { ClientActivity } from '@klang/protocol';

import { db } from './db.js';
import { logger } from './logger.js';

export function recordEndedGame(
  userId: bigint,
  activity: ClientActivity,
  cover: string | null,
  now = Date.now(),
): void {
  recordRecentGame(db, {
    userId,
    gameId: activity.gameId,
    name: activity.name,
    cover,
    endedAt: new Date(now),
  }).catch((error: unknown) => {
    logger.warn({ err: error, userId: userId.toString() }, 'could not record the game');
  });
}

/**
 * What someone has played (docs/02, `user_recent_games`): what the profile's "Activity"
 * tab reads and the sweep of what's expired. The gateway writes it, at the end of each
 * session.
 */
import { deleteExpiredRecentGames, eq, recentGamesOf, schema } from '@klang/db';
import { generate, type RecentGames } from '@klang/shared';

import { db } from './db.js';
import { logger } from './logger.js';
import { relationshipWith } from './mutuals.js';
import { valkey } from './valkey.js';

/**
 * Someone's latest games, as seen by `viewerId`.
 *
 * Whoever can see their profile sees it (`relationshipWith`: a guild in common or a
 * relationship; otherwise, 404), and oneself. Empty if that user has "Show what you’ve
 * played" off, also for them, or if they've blocked the viewer: without an error, which
 * would reveal the block.
 */
export async function visibleRecentGamesOf(
  viewerId: bigint,
  targetId: bigint,
): Promise<RecentGames> {
  const [relationship, [settings]] = await Promise.all([
    viewerId === targetId ? { blockedMe: false } : relationshipWith(viewerId, targetId),
    db
      .select({ showRecentGames: schema.userSettings.showRecentGames })
      .from(schema.userSettings)
      .where(eq(schema.userSettings.userId, targetId))
      .limit(1),
  ]);
  if (relationship.blockedMe || !settings?.showRecentGames) return { games: [] };
  return { games: await recentGamesOf(db, targetId) };
}

const EVERY_MS = 60 * 60 * 1000;
const LOCK = 'recent-games:expiry:lock';

/** Every hour, in a single API instance: what's older than 90 days, out. */
export function scheduleRecentGamesExpiry(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
    if (taken !== 'OK') return;
    const deleted = await deleteExpiredRecentGames(db);
    if (deleted > 0) logger.info({ deleted }, 'expired recent games deleted');
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the expired recent games');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}

/**
 * The game the client sends, before showing it to anyone (docs/03, presencia).
 *
 * The name already arrives validated (Zod, in `connection.ts`); here the start time is
 * clamped to what's possible: neither in the future nor more than a week ago. A badly set
 * clock, or a lying client, can't make someone show as "playing" since 1970.
 */
import type { ClientActivity } from '@klang/protocol';
import { sessionCounts, isSameGame, type Activity } from '@klang/shared';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** `cover`, the cover the gateway has looked up (covers.ts): the client doesn't send it. */
export function publicActivity(
  client: ClientActivity,
  now: number,
  cover: string | null = null,
): Activity {
  const since = Math.min(now, Math.max(now - WEEK_MS, client.startedAt));
  return {
    name: client.name,
    gameId: client.gameId,
    startedAt: new Date(since).toISOString(),
    cover,
  };
}

/**
 * The game session that ends with this change, if it counts for "what they've played"
 * (docs/02, `user_recent_games`): there was a game and now there's another one, none, or the
 * same one reopened (another `startedAt`), and it lasted at least
 * `MIN_SESSION_MINUTES`. The same game repeated (the desktop sends it again on
 * reconnect) doesn't end anything. `after` being `undefined` means the connection is closing.
 *
 * The start time is clamped as in the presence (`publicActivity`): a badly set clock
 * doesn't make a one-second session count.
 */
export function endedGame(
  before: ClientActivity | null,
  after: ClientActivity | null | undefined,
  now: number,
): ClientActivity | null {
  if (before === null) return null;
  if (after && isSameGame(before, after) && after.startedAt === before.startedAt) return null;
  const since = Math.max(now - WEEK_MS, before.startedAt);
  return sessionCounts(since, now) ? before : null;
}

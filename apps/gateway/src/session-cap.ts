/**
 * The cap on sessions open at once per person (docs/03, limits; 0.0.22).
 *
 * Each session costs memory here (its subscriptions, its socket) and in Valkey (its RESUME
 * buffer, its presence), and a single account opening connections in a loop from many IPs
 * had no ceiling. With `MAX_SESSIONS_PER_USER` open, the next one closes the **oldest** with
 * 4014, wherever it is: the notice goes through the person's channel
 * (`GATEWAY_SESSIONS_EVICTED`), which every instance with one of their sessions listens to.
 *
 * The order lives in a sorted set by when each session identified, across all instances.
 * Whatever is left there from an instance that died without cleaning up is recognised because
 * it's no longer in the presence set (presence.ts), which expires without heartbeats: it's
 * dropped before counting, so it never takes the place of a live one.
 */
import { MAX_SESSIONS_PER_USER, RESUME_BUFFER_TTL_SECONDS } from '@klang/protocol';
import { presenceSessionsKey } from '@klang/shared';

import { valkey } from './valkey.js';

/** `gw:sessions:{userId}`: session id → when it identified (ms). */
export function sessionOrderKey(userId: bigint): string {
  return `gw:sessions:${userId.toString()}`;
}

/**
 * Records a live session and returns the ones that go over the cap, oldest first (none
 * almost always). Called once the session is in the presence set (`addSession`), so it
 * counts itself. A resumed session keeps its place (`NX`).
 */
export async function admitSession(userId: bigint, sessionId: string): Promise<string[]> {
  const key = sessionOrderKey(userId);
  const [, [, ids]] = (await valkey
    .multi()
    .zadd(key, 'NX', Date.now(), sessionId)
    .zrange(key, 0, -1)
    .expire(key, RESUME_BUFFER_TTL_SECONDS)
    .exec()) as [unknown, [Error | null, string[]], unknown];

  if (ids.length <= MAX_SESSIONS_PER_USER) return [];

  // Only now, with more than the cap: which are still alive.
  const alive = (await valkey.smismember(presenceSessionsKey(userId.toString()), ...ids)) as (
    0 | 1
  )[];
  const dead = ids.filter((id, index) => alive[index] !== 1 && id !== sessionId);
  const live = ids.filter((id) => !dead.includes(id));
  const evicted = live.slice(0, Math.max(0, live.length - MAX_SESSIONS_PER_USER));

  const gone = [...dead, ...evicted];
  if (gone.length > 0) await valkey.zrem(key, ...gone);
  return evicted;
}

/** The session is no longer live here (closed). If it resumes, `admitSession` puts it back. */
export async function forgetSessionOrder(userId: bigint, sessionId: string): Promise<void> {
  await valkey.zrem(sessionOrderKey(userId), sessionId);
}

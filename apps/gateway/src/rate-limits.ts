/**
 * Gateway rate limit (docs/01, docs/03, docs/09).
 *
 * Two different things:
 *
 * - **New connections per IP**, in Valkey: shared between instances, because whoever
 *   reconnects in a loop can land on any of them. Checked in the `upgrade`, before opening
 *   the socket.
 * - **Frames per connection**, in memory: a socket lives in a single instance, and checking
 *   Valkey on every frame would cost a round trip per heartbeat. The general budget is
 *   Discord's (120 per minute), and presence has its own, much shorter one, because each
 *   status change is fanned out to all of the person's servers: without it, a modified
 *   client turned one frame into thousands of events.
 */
import { GATEWAY_RATE_LIMITS } from '@klang/protocol';
import { TOKEN_BUCKET_SCRIPT, ipBucketKey, type Bucket } from '@klang/shared';

import { env } from './env.js';
import { valkey } from './valkey.js';

// The bucket `name`s are part of Valkey keys (`rl:<name>:<ip>`), a cache that rebuilds itself.
export const CONNECTIONS: Bucket = {
  name: 'gateway-connection',
  capacity: env.GATEWAY_CONNECTIONS_PER_5_MIN,
  windowSeconds: 5 * 60,
};

export const FRAMES: Bucket = {
  name: 'frames',
  capacity: GATEWAY_RATE_LIMITS.frames.capacity,
  windowSeconds: GATEWAY_RATE_LIMITS.frames.windowSeconds,
};

export const PRESENCE: Bucket = {
  name: 'presence',
  capacity: GATEWAY_RATE_LIMITS.presence.capacity,
  windowSeconds: GATEWAY_RATE_LIMITS.presence.windowSeconds,
};

/** Op 4, per person (all their connections on this instance): docs/03, limits. */
export const VOICE: Bucket = {
  name: 'voice',
  capacity: GATEWAY_RATE_LIMITS.voice.capacity,
  windowSeconds: GATEWAY_RATE_LIMITS.voice.windowSeconds,
};

/** Op 13 with `query`, per person: the expensive one (members.ts). */
export const MEMBER_SEARCH: Bucket = {
  name: 'member-search',
  capacity: GATEWAY_RATE_LIMITS.memberSearch.capacity,
  windowSeconds: GATEWAY_RATE_LIMITS.memberSearch.windowSeconds,
};

/** Op 13 without `query` (the list's pages), per person: looser, but a bucket all the same. */
export const MEMBER_PAGES: Bucket = {
  name: 'member-pages',
  capacity: GATEWAY_RATE_LIMITS.memberPages.capacity,
  windowSeconds: GATEWAY_RATE_LIMITS.memberPages.windowSeconds,
};

/**
 * Whose bucket a connection spends: the IPv4 as is, and an IPv6 by its /64 (0.0.22), the same
 * subject as the API's per-IP buckets (`ipBucketKey`, @klang/shared).
 */
export function connectionKey(ip: string): string {
  return ipBucketKey(ip);
}

/**
 * Spends a connection of that IP. Returns the seconds left before trying again, or 0 if it
 * can connect right away.
 *
 * If Valkey doesn't respond, it lets it through: without Valkey the gateway can't redeem
 * tickets either, so the connection won't get anywhere, and closing the door on everyone
 * because of a failure of ours would be worse than the abuse this prevents.
 */
export async function connectRetryAfter(ip: string): Promise<number> {
  try {
    const [allowed, , retryAfter] = (await valkey.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      `rl:${CONNECTIONS.name}:${connectionKey(ip)}`,
      String(CONNECTIONS.capacity),
      String(CONNECTIONS.capacity / CONNECTIONS.windowSeconds),
      String(Date.now()),
    )) as [number, number, number];
    return allowed === 1 ? 0 : Math.max(1, retryAfter);
  } catch {
    return 0;
  }
}

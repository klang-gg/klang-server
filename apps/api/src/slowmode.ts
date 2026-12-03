/**
 * Slowmode (docs/02, slowmode): how long each person waits between one message and
 * the next in a channel with `rate_limit_per_user`.
 *
 * One Valkey key per channel and person with the slowmode's expiry, set with `SET NX`: if
 * it was already there, it isn't their turn yet. No Postgres on the message path (the
 * channel's value comes in the cached access) and nothing to clean up: the key expires on
 * its own. In a channel without slowmode, or for someone who doesn't wait, Valkey isn't
 * even asked.
 */
import { ErrorCode, bypassesSlowmode } from '@klang/shared';

import { ApiError } from './errors.js';
import { valkey } from './valkey.js';

/** With the rate limits' prefix: clearing them in tests (`rl:*`) also clears this. */
export function slowmodeKey(channelId: bigint, userId: bigint): string {
  return `rl:slowmode:${channelId.toString()}:${userId.toString()}`;
}

/** What `takeSlowmodeTurn` returns: how to undo it if the message doesn't go out after all. */
export interface SlowmodeTurn {
  release(): Promise<void>;
}

const NO_TURN: SlowmodeTurn = { release: () => Promise.resolve() };

/**
 * Spends someone's turn in a channel with slowmode, or throws `6009` (429) with the
 * seconds they have left (`details.retryAfterSeconds`, and `retryAfter`, which the route turns
 * into its header: `retry-after` in `/api/v1`).
 *
 * Whoever manages messages or the channel doesn't wait (`bypassesSlowmode`), nor does
 * anyone in a channel with slowmode off.
 */
export async function takeSlowmodeTurn(options: {
  readonly channelId: bigint;
  readonly userId: bigint;
  readonly seconds: number;
  readonly permissions: bigint;
  /** Tells the client how long to wait (services/actor.ts, `ServiceContext.retryAfter`). */
  readonly retryAfter: (seconds: number) => void;
}): Promise<SlowmodeTurn> {
  const { channelId, userId, seconds, permissions, retryAfter } = options;
  if (seconds <= 0 || bypassesSlowmode(permissions)) return NO_TURN;

  const key = slowmodeKey(channelId, userId);
  const set = await valkey.set(key, '1', 'EX', seconds, 'NX');
  if (set === 'OK') {
    return {
      // The message didn't go out (some later error): nobody waits for it. It comes right
      // after, so the key is still the one just set.
      release: async () => {
        await valkey.del(key).catch(() => undefined);
      },
    };
  }

  // There was one already: what's left of it. If it expired right between the two calls,
  // one second (so they try again straight away).
  const ms = await valkey.pttl(key);
  const remaining = Math.max(1, Math.ceil(ms / 1000));
  retryAfter(remaining);
  throw new ApiError(ErrorCode.SLOWMODE_ACTIVE, 429, { retryAfterSeconds: remaining });
}

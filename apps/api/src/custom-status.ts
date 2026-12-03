/**
 * The custom status (Klang 0.0.28, P1; docs/02, `users.custom_status_*`): what gets written when
 * someone sets or removes it (`PATCH /users/@me`). Announcing it is the gateway's (docs/03): it
 * keeps it in the presence hash and clears it when it expires.
 */
import {
  ErrorCode,
  resolveCustomStatusExpiry,
  type CustomStatusEmoji,
  type CustomStatusInput,
} from '@klang/shared';

import { usableEmojis } from './emojis.js';
import { ApiError } from './errors.js';

/** The three columns, as `users` stores them. */
export interface CustomStatusColumns {
  readonly customStatusText: string | null;
  readonly customStatusEmoji: CustomStatusEmoji | null;
  readonly customStatusExpiresAt: Date | null;
}

const REMOVED: CustomStatusColumns = {
  customStatusText: null,
  customStatusEmoji: null,
  customStatusExpiresAt: null,
};

/**
 * What to write for a status set at `now` (null: removed). A server emoji only if the person can
 * use it, the same rule as in a message (`usableEmojis`: they're in its server), with its real name
 * and whether it moves; otherwise `UNKNOWN_EMOJI`, like a reaction. "Today" ends at the next
 * midnight of the zone the client sends (`resolveCustomStatusExpiry`).
 */
export async function customStatusColumns(
  userId: bigint,
  input: CustomStatusInput | null,
  now: Date,
): Promise<CustomStatusColumns> {
  if (input === null) return REMOVED;

  let emoji: CustomStatusEmoji | null = null;
  if (input.emoji) {
    if ('id' in input.emoji) {
      const stored = (await usableEmojis(userId, [BigInt(input.emoji.id)])).get(input.emoji.id);
      if (!stored) throw new ApiError(ErrorCode.UNKNOWN_EMOJI, 404);
      emoji = {
        id: input.emoji.id,
        name: stored.name,
        ...(stored.animated ? { animated: true } : {}),
      };
    } else {
      emoji = { name: input.emoji.name };
    }
  }

  return {
    customStatusText: input.text,
    customStatusEmoji: emoji,
    customStatusExpiresAt: resolveCustomStatusExpiry(input.expiresIn, now, input.timeZone),
  };
}

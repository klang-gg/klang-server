/**
 * A voice channel's status (docs/05, voice channel status): a short text,
 * "Ranked, do not disturb" or "Watching the final", that everyone who sees the channel sees.
 * Like Discord's "voice channel status".
 *
 * It belongs to the ongoing call, not to the channel: it's deleted on its own when the
 * channel empties. It's set by whoever is inside and can speak, and at any time by whoever
 * manages the channel. The same rule in the API (which decides) and in the interface
 * (which shows or hides).
 */
import { z } from 'zod';

import { Permission, has } from './permissions.js';

/** Characters at most (code points: an emoji counts as one, as the writer sees it). */
export const VOICE_STATUS_MAX_LENGTH = 100;

/**
 * What doesn't fit in a line of the channel list: control characters (line breaks and
 * tabs included) and the marks that change text direction, which would make the status
 * paint over another channel's name. The zero-width joiner is fine: without it composite
 * emojis break (families, flags with text).
 */
const NOT_IN_ONE_LINE = /[\p{Cc}‪-‮⁦-⁩]/u;

/** How long a status is, as the field's counter counts it. */
export function voiceStatusLength(text: string): number {
  return Array.from(text).length;
}

/**
 * A status's text: one line, no spaces at the ends, 100 at most. Empty means removing it.
 * The cap before trimming is only there to avoid reading a huge body.
 */
export const voiceStatusTextSchema = z
  .string()
  .max(VOICE_STATUS_MAX_LENGTH * 10)
  .trim()
  .refine((text) => !NOT_IN_ONE_LINE.test(text), {
    message: 'A channel status is a single line of text.',
  })
  .refine((text) => voiceStatusLength(text) <= VOICE_STATUS_MAX_LENGTH, {
    message: `A channel status is ${String(VOICE_STATUS_MAX_LENGTH)} characters at most.`,
  });

/** `PUT /channels/:id/voice-status`. `null` or empty remove it. */
export const setVoiceStatusSchema = z.object({
  status: voiceStatusTextSchema
    .nullable()
    .transform((text) => (text === null || text === '' ? null : text)),
});

export type SetVoiceStatus = z.output<typeof setVoiceStatusSchema>;

/** What the route returns: the status as it was saved. */
export interface VoiceStatus {
  readonly status: string | null;
}

/** Why a voice channel's status can't be set (or removed). */
export type VoiceStatusDenial = 'no-permission' | 'empty-channel';

/**
 * Whether someone can set or remove the status of a server voice channel.
 *
 * - With `MANAGE_CHANNELS` on the channel, always (like in Discord).
 * - Otherwise, being inside and able to speak: `SPEAK` and not muted by a moderator
 *   (whoever can't speak in the call doesn't announce it either).
 *
 * And a new status only with someone inside: it belongs to the ongoing call, and in an
 * empty channel it would be deleted on its own without anyone seeing it. Removing it is
 * always possible.
 */
export function voiceStatusDenial(input: {
  /** The requester's permissions on that channel, already resolved (timeout included). */
  readonly permissions: bigint;
  /** Their voice state if they're in that channel; `null` if not. */
  readonly voiceState: { readonly mute: boolean } | null;
  /** How many people are in the channel right now. */
  readonly occupants: number;
  /** Whether what's asked is removing it. */
  readonly clear: boolean;
}): VoiceStatusDenial | null {
  const manages = has(input.permissions, Permission.MANAGE_CHANNELS);
  const canSpeak =
    input.voiceState !== null && !input.voiceState.mute && has(input.permissions, Permission.SPEAK);
  if (!manages && !canSpeak) return 'no-permission';
  if (!input.clear && input.occupants === 0) return 'empty-channel';
  return null;
}

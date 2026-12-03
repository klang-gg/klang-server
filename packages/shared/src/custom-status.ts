/**
 * The custom status (Klang 0.0.28, P1; docs/02, "Perfil y privacidad", `users.custom_status_*`):
 * a text of up to 128 characters, an optional emoji and when it expires. What travels is
 * `customStatusSchema` (user.ts); here, what's written and the pure helpers around time.
 */
import { z } from 'zod';

import { EMOJI_NAME_PATTERN, graphemesOf, isUnicodeEmoji } from './emojis.js';
import {
  CUSTOM_STATUS_TEXT_MAX_LENGTH,
  customStatusSchema,
  snowflakeSchema,
  updateProfileSchema,
  type CustomStatus,
  type CustomStatusEmoji,
} from './user.js';

/**
 * When it expires, as the menu offers it: in 30 minutes, 1 hour, 4 hours, "today" (at the next
 * midnight of the person's time zone) or never.
 */
export const CUSTOM_STATUS_EXPIRY_CHOICES = ['30m', '1h', '4h', 'today', 'never'] as const;
export const customStatusExpirySchema = z.enum(CUSTOM_STATUS_EXPIRY_CHOICES);
export type CustomStatusExpiry = z.infer<typeof customStatusExpirySchema>;

const EXPIRY_MS: Record<Exclude<CustomStatusExpiry, 'today' | 'never'>, number> = {
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
};

/** Whether `timeZone` is an IANA zone this runtime knows (`Europe/Madrid`, `UTC`…). */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone === '' || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const knownTimeZoneSchema = z.string().refine(isValidTimeZone, { message: 'Unknown time zone.' });

/** The wall-clock fields of `instant` in `timeZone`. */
function wallClock(instant: number, timeZone: string): number[] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(instant));
  const field = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return [
    field('year'),
    field('month'),
    field('day'),
    field('hour'),
    field('minute'),
    field('second'),
  ];
}

/** How far `timeZone` is ahead of UTC at `instant`, in ms (whole seconds). */
function offsetAt(instant: number, timeZone: string): number {
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = wallClock(
    instant,
    timeZone,
  );
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The next midnight after `now` in `timeZone`: the start of tomorrow there. A day where midnight
 * doesn't exist (a daylight saving change at 00:00) ends at the first instant of the next day.
 */
export function nextMidnightIn(timeZone: string, now: Date): Date {
  const [year = 0, month = 1, day = 1] = wallClock(now.getTime(), timeZone);
  // Tomorrow's 00:00 as if it were UTC, then corrected by the zone's offset at that time (twice:
  // the offset at the guess can differ from the one at the result when the day changes it).
  const target = Date.UTC(year, month - 1, day + 1);
  let guess = target - offsetAt(now.getTime(), timeZone);
  for (let i = 0; i < 2; i++) guess = target - offsetAt(guess, timeZone);
  // A midnight skipped by the clock lands an hour early, still in today: move to the next day.
  const [, , dayAtGuess = 0] = wallClock(guess, timeZone);
  if (dayAtGuess === day) guess += 60 * 60_000;
  return new Date(guess);
}

/**
 * When a status set at `now` with `choice` expires, or null (`never`). "Today" needs the person's
 * time zone (the client sends it, `Intl.DateTimeFormat().resolvedOptions().timeZone`); without a
 * valid one it's UTC's midnight.
 */
export function resolveCustomStatusExpiry(
  choice: CustomStatusExpiry,
  now: Date,
  timeZone?: string,
): Date | null {
  switch (choice) {
    case 'never':
      return null;
    case 'today':
      return nextMidnightIn(
        timeZone !== undefined && isValidTimeZone(timeZone) ? timeZone : 'UTC',
        now,
      );
    default:
      return new Date(now.getTime() + EXPIRY_MS[choice]);
  }
}

/**
 * The status if it's still on at `now`, or null: what a client paints, so that one whose
 * removal arrives late (or never, with the connection down) disappears at its time anyway.
 */
export function liveCustomStatus(
  status: CustomStatus | null | undefined,
  now: number,
): CustomStatus | null {
  if (!status) return null;
  if (status.expiresAt !== null && Date.parse(status.expiresAt) <= now) return null;
  return status;
}

/**
 * The emoji, as written: a single Unicode emoji (`name`), or a server one (`id`, with its name).
 * The API checks that a server one is one the person can use (as in a message, docs/02).
 */
export const customStatusEmojiInputSchema = z.union([
  z.strictObject({
    name: z
      .string()
      .max(64)
      .refine((name) => graphemesOf(name).length === 1 && isUnicodeEmoji(name), {
        message: 'That isn’t an emoji.',
      }),
  }),
  z.strictObject({
    id: snowflakeSchema,
    name: z.string().regex(EMOJI_NAME_PATTERN),
    animated: z.boolean().optional(),
  }),
]);

/**
 * Setting a custom status (`PATCH /users/@me`, `customStatus`; null removes it): a text (one line,
 * up to 128), an emoji, or both, and when it expires. With `today`, the person's time zone.
 */
export const customStatusInputSchema = z
  .object({
    text: z
      .string()
      .trim()
      .max(CUSTOM_STATUS_TEXT_MAX_LENGTH, {
        message: `A status can’t be longer than ${String(CUSTOM_STATUS_TEXT_MAX_LENGTH)} characters.`,
      })
      .refine((text) => !/[\r\n]/.test(text), { message: 'A status is a single line of text.' })
      .nullable()
      .optional()
      .transform((text) => (text === undefined || text === null || text === '' ? null : text)),
    emoji: customStatusEmojiInputSchema.nullable().optional(),
    expiresIn: customStatusExpirySchema,
    timeZone: knownTimeZoneSchema.optional(),
  })
  .refine((input) => input.text !== null || (input.emoji ?? null) !== null, {
    message: 'Write something or choose an emoji.',
  });
export type CustomStatusInput = z.infer<typeof customStatusInputSchema>;

/** The emoji as it's stored and travels, from what was written. */
export function storedCustomStatusEmoji(
  emoji: z.infer<typeof customStatusEmojiInputSchema>,
): CustomStatusEmoji {
  return 'id' in emoji
    ? { id: emoji.id, name: emoji.name, ...(emoji.animated === true ? { animated: true } : {}) }
    : { name: emoji.name };
}

/**
 * Someone's custom status in a list (the `READY`'s and a members page's `customStatuses`), like
 * `userActivitySchema`: only of those who have one and whom the receiver sees (R6).
 */
export const userCustomStatusSchema = customStatusSchema.extend({ userId: snowflakeSchema });
export type UserCustomStatus = z.infer<typeof userCustomStatusSchema>;

/**
 * The custom status as stored (`users.custom_status_*`) to what travels, or null: none, or one
 * that has already expired at `now` (the gateway clears it at its time, but a read can get there
 * first, or nobody was connected to clear it).
 */
export function storedCustomStatus(
  row: {
    readonly customStatusText: string | null;
    readonly customStatusEmoji: CustomStatusEmoji | null;
    readonly customStatusExpiresAt: Date | null;
  },
  now: number,
): CustomStatus | null {
  if (row.customStatusText === null && row.customStatusEmoji === null) return null;
  if (row.customStatusExpiresAt !== null && row.customStatusExpiresAt.getTime() <= now) {
    return null;
  }
  return {
    text: row.customStatusText,
    emoji: row.customStatusEmoji,
    expiresAt: row.customStatusExpiresAt?.toISOString() ?? null,
  };
}

/**
 * `PATCH /users/@me` (Klang 0.0.28): the profile (`updateProfileSchema`) and the custom status,
 * which isn't profile but is set from the same places (your card and Settings › Profile). `null`
 * removes it.
 */
export const updateMyUserSchema = updateProfileSchema.extend({
  customStatus: customStatusInputSchema.nullable().optional(),
});
export type UpdateMyUserInput = z.input<typeof updateMyUserSchema>;

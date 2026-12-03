/**
 * Muting a server, a DM, a group or a server channel, for you (docs/02, muting;
 * docs/03, muting; 18 October 2026). Like in Discord: 15 minutes, 1 hour, 8 hours,
 * 24 hours or until you turn it back on.
 *
 * It's stored in the account (`guild_members.muted_until` and `read_states.muted_until`) and
 * expires on its own, by comparing with the clock. Here, what the API, the gateway and the
 * client share: the durations, how "forever" is stored, how it goes out and which mention counts.
 */
import { z } from 'zod';

import { snowflakeSchema } from './user.js';

/** The menu's durations, in seconds: 15 minutes, 1 hour, 8 hours and 24 hours. */
export const MUTE_DURATIONS = [900, 3_600, 28_800, 86_400] as const;
export type MuteDuration = (typeof MUTE_DURATIONS)[number];

/**
 * The body of `PUT …/mute`: one of the durations, or `null`, until you turn it back on.
 * No other: the menu doesn't offer more and the API doesn't accept them.
 */
export const muteRequestSchema = z.strictObject({
  durationSeconds: z.literal(MUTE_DURATIONS).nullable(),
});
export type MuteRequest = z.infer<typeof muteRequestSchema>;

/**
 * What is stored for "until I turn it back on". Postgres has `infinity`, but the driver
 * reads it as an invalid date; a far-off date compares the same in SQL and in JS.
 * It never leaves the API or the gateway: outwards it's `until: null`.
 */
export const MUTE_FOREVER = new Date('9999-12-31T23:59:59.000Z');

/** Until when a mute starting now is stored. */
export function muteUntil(durationSeconds: MuteDuration | null, now: number = Date.now()): Date {
  return durationSeconds === null ? MUTE_FOREVER : new Date(now + durationSeconds * 1000);
}

/**
 * A stored mute, as it goes out: `null` if there's none or it has already expired;
 * `{ until: null }` if it's until you turn it back on.
 */
export function activeMute(
  stored: Date | null | undefined,
  now: number = Date.now(),
): { readonly until: string | null } | null {
  if (!stored) return null;
  const ms = stored.getTime();
  if (!(ms > now)) return null;
  return { until: ms >= MUTE_FOREVER.getTime() ? null : stored.toISOString() };
}

/** What is muted: a guild (a server, a DM or a group) or a server channel. */
export const muteScopeSchema = z.enum(['guild', 'channel']);
export type MuteScope = z.infer<typeof muteScopeSchema>;

/**
 * An active mute, in the `READY` and in the response of `PUT …/mute`. `until` is the time
 * in ISO, or `null`: until you turn it back on.
 */
export const muteSchema = z.object({
  scope: muteScopeSchema,
  id: snowflakeSchema,
  until: z.string().nullable(),
});
export type Mute = z.infer<typeof muteSchema>;

/** On the client, a mute is until when, in milliseconds: `Infinity`, forever. */
export function untilToMillis(until: string | null): number {
  if (until === null) return Number.POSITIVE_INFINITY;
  const ms = Date.parse(until);
  return Number.isFinite(ms) ? ms : 0;
}

/** Whether it's still muted: without a mute (`undefined`) or past its time, no. */
export function isMutedNow(until: number | undefined, now: number = Date.now()): boolean {
  return until !== undefined && until > now;
}

/** How a server message mentions you. */
export interface ServerMention {
  /** You, by your name (`<@you>`). */
  readonly direct: boolean;
  /** A role you have (`<@&role>`). */
  readonly byRole: boolean;
  /** `@everyone`. */
  readonly general: boolean;
}

/**
 * Whether a mention claims you: it adds to your counter and, with your preferences, rings
 * and notifies. In a muted server or channel, only what's for you (your name or a role of
 * yours), as in Discord; `@everyone`, no. The API uses it when counting
 * (`countMentions`) and the client when adding what arrives live, so both say the same.
 */
export function mentionClaimsYou(mention: ServerMention, muted: boolean): boolean {
  return mention.direct || mention.byRole || (mention.general && !muted);
}

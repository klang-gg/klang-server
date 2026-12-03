/**
 * Slowmode and timeout (October 2026): the constants, schemas and calculations shared by
 * the API, the gateway and the web. Pure, like `permissions.ts`.
 */
import { z } from 'zod';

import { Permission, has } from './permissions.js';

/**
 * The slowmode values the interface offers, in seconds: Discord's. The server accepts any
 * from 0 to `MAX_SLOWMODE` (`updateChannelSchema`).
 */
export const SLOWMODE_OPTIONS = [
  0, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600,
] as const;

/** Six hours, Discord's cap. */
export const MAX_SLOWMODE = 21_600;

/**
 * Whether someone skips the slowmode in a channel: whoever manages its messages or the
 * channel (and with that the owner and `ADMINISTRATOR`, who have everything), like in Discord.
 */
export function bypassesSlowmode(channelPermissions: bigint): boolean {
  return (
    has(channelPermissions, Permission.MANAGE_MESSAGES) ||
    has(channelPermissions, Permission.MANAGE_CHANNELS)
  );
}

/** The timeout durations the interface offers, in seconds: Discord's. */
export const TIMEOUT_DURATIONS = [60, 300, 600, 3600, 86_400, 604_800] as const;

/** 28 days, Discord's cap: the most the server accepts. */
export const MAX_TIMEOUT = 28 * 86_400;

/** The reason recorded in the audit log, like the ban one. */
export const TIMEOUT_REASON_MAX_LENGTH = 512;

/**
 * `PUT /guilds/:id/members/:userId/timeout`: how long, in seconds from now (the time is set
 * by the server, not by the requester's clock), and why.
 */
export const timeoutMemberSchema = z.object({
  seconds: z.number().int().min(1).max(MAX_TIMEOUT),
  reason: z.string().trim().max(TIMEOUT_REASON_MAX_LENGTH).optional(),
});

export type TimeoutMemberInput = z.infer<typeof timeoutMemberSchema>;

/**
 * Whether a time (ISO, as it travels in the member object) is in the future: the person is
 * still timed out. It expires on its own by comparing with the clock (docs/04, timeouts).
 */
export function isTimedOutNow(until: string | null | undefined, now: number = Date.now()): boolean {
  if (until == null) return false;
  const ms = Date.parse(until);
  return Number.isFinite(ms) && ms > now;
}

/** The seconds a timeout has left (rounding up), or 0. */
export function timeoutSecondsLeft(
  until: string | null | undefined,
  now: number = Date.now(),
): number {
  if (until == null) return 0;
  const ms = Date.parse(until);
  if (!Number.isFinite(ms) || ms <= now) return 0;
  return Math.ceil((ms - now) / 1000);
}

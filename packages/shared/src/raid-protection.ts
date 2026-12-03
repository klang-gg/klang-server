/**
 * A server's raid protection (docs/02, raid protection; docs/07, row 18; 24
 * October 2026). Four controls, free for every server and in the hands of whoever has
 * `MANAGE_GUILD`:
 *
 * 1. **The verification level**, like Discord's: it limits **writing**, not joining.
 * 2. **The minimum account age to join.**
 * 3. **Pausing joins** for a while, or until they're resumed.
 * 4. **The automatic alert**: if too many people join at once, they pause on their own.
 *
 * Here, what the API, the gateway and the web share: the options, what's stored and the
 * decisions, pure and with their tests. The API decides; the web explains it with the same.
 */
import { z } from 'zod';

import { Permission, has } from './permissions.js';

// --- The verification level ---

/**
 * The levels, from lowest to highest. **They stack**, like in Discord: each one requires
 * the previous ones' and something more. "Account older than 10 minutes" also requires a
 * registered account with a verified email.
 *
 * - `none`: nothing.
 * - `registered`: a registered account (an anonymous guest, no).
 * - `email`: with a verified email (Discord's `LOW`).
 * - `account_age`: the account is older than 10 minutes (the `MEDIUM`, which there is 5).
 * - `member_age`: has been in the server for more than 10 minutes (the `HIGH`).
 *
 * Discord's `VERY_HIGH` (a verified phone) doesn't exist here: it translates as
 * `member_age`, the highest there is (`verificationLevelFromDiscord`).
 */
export const VERIFICATION_LEVELS = [
  'none',
  'registered',
  'email',
  'account_age',
  'member_age',
] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];
export const verificationLevelSchema = z.enum(VERIFICATION_LEVELS);

/** What each level above `none` requires: what someone who can't write is missing. */
export type VerificationRequirement = Exclude<VerificationLevel, 'none'>;

/** The 10 minutes of `account_age` and `member_age`. */
export const VERIFICATION_WAIT_SECONDS = 600;

/**
 * What "writing" covers in a channel's access (docs/04, verification level): sending
 * messages (also polls, GIFs and "is typing"), uploading attachments (`ATTACH_FILES`:
 * requesting the upload already takes up storage, even if the message doesn't arrive) and
 * reacting. Opening a ticket, pressing a role panel and setting a voice channel's status are
 * checked by their own routes. Speaking in voice and voting in a poll, no, like in Discord.
 */
export const VERIFICATION_GATED_PERMISSIONS: bigint =
  Permission.SEND_MESSAGES | Permission.ATTACH_FILES | Permission.ADD_REACTIONS;

/** What needs to be known about someone to check a server's level. */
export interface VerificationSubject {
  readonly level: VerificationLevel;
  readonly anonymous: boolean;
  readonly emailVerified: boolean;
  /** `users.created_at`, in ms. For an anonymous account that later registered, the original one. */
  readonly accountCreatedAt: number;
  /** `guild_members.joined_at`, in ms: since when they've been in this server. */
  readonly memberSince: number;
}

/** What someone is missing to write and, if it's a matter of waiting, until when (ms). */
export interface PendingVerification {
  readonly requirement: VerificationRequirement;
  /** With `account_age` or `member_age`, when they'll be able to; with the others, `null` (it's up to them). */
  readonly until: number | null;
}

/**
 * What someone is missing to write in a server with that level, or `null` if nothing. It
 * checks the requirements in order and says the first one not met: a guest in a
 * `member_age` server is asked to register, which is the first thing they can do.
 *
 * It doesn't check who is exempt (`isVerificationExempt`): the caller decides that.
 */
export function pendingVerification(
  data: VerificationSubject,
  now: number = Date.now(),
): PendingVerification | null {
  const rank = VERIFICATION_LEVELS.indexOf(data.level);
  const requires = (level: VerificationRequirement): boolean =>
    rank >= VERIFICATION_LEVELS.indexOf(level);
  const wait = VERIFICATION_WAIT_SECONDS * 1000;

  if (requires('registered') && data.anonymous) return { requirement: 'registered', until: null };
  if (requires('email') && !data.emailVerified) return { requirement: 'email', until: null };
  if (requires('account_age') && data.accountCreatedAt + wait > now) {
    return { requirement: 'account_age', until: data.accountCreatedAt + wait };
  }
  if (requires('member_age') && data.memberSince + wait > now) {
    return { requirement: 'member_age', until: data.memberSince + wait };
  }
  return null;
}

/**
 * Who doesn't go through the level (docs/04, verification level): the owner, whoever has
 * `ADMINISTRATOR` and whoever has **any role** apart from `@everyone`, like in Discord. A
 * role is given by someone who moderates, so having one means having gone through someone.
 * So that this door doesn't open by itself, pressing a role panel also requires meeting the level.
 */
export function isVerificationExempt(input: {
  readonly isOwner: boolean;
  /** How many roles they have, not counting `@everyone`. */
  readonly roles: number;
  /** Their resolved permissions (in the server or in the channel). */
  readonly permissions: bigint;
}): boolean {
  return input.isOwner || input.roles > 0 || has(input.permissions, Permission.ADMINISTRATOR);
}

/**
 * The level of a Discord template (`verification_level`, 0-4), translated: `LOW` is the
 * email, `MEDIUM` the account age, `HIGH` the age in the server, and `VERY_HIGH` (the
 * phone), the highest there is here. What isn't understood, `none`. It's shown in the import
 * preview, but not applied: the server starts without a level (docs/02).
 */
export function verificationLevelFromDiscord(level: number | null | undefined): VerificationLevel {
  switch (level) {
    case 1:
      return 'email';
    case 2:
      return 'account_age';
    case 3:
    case 4:
      return 'member_age';
    default:
      return 'none';
  }
}

// --- The age to join ---

/**
 * The minimum account ages that can be required to join, in seconds: no minimum, 10
 * minutes, 1 hour, 1 day and 1 week. No other.
 */
export const MIN_ACCOUNT_AGES = [0, 600, 3_600, 86_400, 604_800] as const;
export type MinAccountAge = (typeof MIN_ACCOUNT_AGES)[number];

// --- Pausing joins ---

/** How long joins are paused by hand: 1 hour, 6 hours or 24 hours (or `null`, forever). */
export const JOIN_PAUSE_DURATIONS = [3_600, 21_600, 86_400] as const;
export type JoinPauseDuration = (typeof JOIN_PAUSE_DURATIONS)[number];

/** The body of `PUT /guilds/:id/join-pause`. */
export const pauseJoinsSchema = z.strictObject({
  durationSeconds: z.literal(JOIN_PAUSE_DURATIONS).nullable(),
});
export type PauseJoins = z.infer<typeof pauseJoinsSchema>;

/**
 * What's stored for "until they're resumed", like `MUTE_FOREVER`: a far-off date
 * compares the same in SQL and in JS. It never goes out: it's `until: null`.
 */
export const JOIN_PAUSE_FOREVER = new Date('9999-12-31T23:59:59.000Z');

/** Until when a pause starting now is stored. */
export function joinPauseUntil(durationSeconds: number | null, now: number = Date.now()): Date {
  return durationSeconds === null ? JOIN_PAUSE_FOREVER : new Date(now + durationSeconds * 1000);
}

/** The pause as it travels in the server (`joinsPause`): `null` if there's none. */
export const joinsPauseSchema = z.object({
  /** Until when (ISO), or `null`: until someone resumes them. */
  until: z.string().nullable(),
  /** Whether the automatic alert set it and not a person. */
  automatic: z.boolean(),
  /**
   * The platform staff set it (docs/02, pausing joins from the panel; 0.0.22): whoever manages
   * the server can't resume them (`4063`). Optional to read: an API before 0.0.22 doesn't send it.
   */
  staff: z.boolean().optional(),
});
export type JoinsPause = z.infer<typeof joinsPauseSchema>;

/** A stored pause, as it goes out: `null` if there's none or it has already ended. */
export function activeJoinsPause(
  until: Date | null | undefined,
  automatic: boolean,
  now: number = Date.now(),
  staff = false,
): JoinsPause | null {
  if (!until) return null;
  const ms = until.getTime();
  if (!(ms > now)) return null;
  return {
    until: ms >= JOIN_PAUSE_FOREVER.getTime() ? null : until.toISOString(),
    automatic,
    staff,
  };
}

/** Whether a pause that arrives in the view is still on now (the web compares it with the clock). */
export function isJoinsPauseActive(
  pause: JoinsPause | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!pause) return false;
  return pause.until === null || Date.parse(pause.until) > now;
}

// --- Joining ---

/** Why someone can't join a server now, or `null` if they can. */
export type ServerJoinDenial =
  | {
      readonly reason: 'paused';
      /** Until when (ms), or `null` if it's until someone resumes them. */
      readonly until: number | null;
    }
  | {
      readonly reason: 'accountAge';
      /** When their account will have the required age (ms). */
      readonly until: number;
      readonly minSeconds: number;
    };

/**
 * Whether someone can join a server (through an invite, through Discovery or wherever).
 * First the pause, which applies to everyone; then the age of **their account**
 * (`users.created_at`: an anonymous one that later registered counts from when it was
 * created).
 */
export function serverJoinDenial(
  input: {
    readonly pausedUntil: Date | null;
    readonly minSeconds: number;
    readonly accountCreatedAt: number;
  },
  now: number = Date.now(),
): ServerJoinDenial | null {
  const pause = activeJoinsPause(input.pausedUntil, false, now);
  if (pause) {
    return { reason: 'paused', until: pause.until === null ? null : Date.parse(pause.until) };
  }
  const until = input.accountCreatedAt + input.minSeconds * 1000;
  if (input.minSeconds > 0 && until > now) {
    return { reason: 'accountAge', until, minSeconds: input.minSeconds };
  }
  return null;
}

// --- The automatic alert ---

/**
 * The raid alert (docs/02, raid protection): how many joins in how much time
 * trigger it and what it does. If in `VENTANA` seconds `raidAlertThreshold(miembros)`
 * people or more join, joins are paused for `PAUSA` seconds and whoever manages the server
 * is warned. It doesn't look at a server's first 24 hours (`GRACIA`): it's when a community
 * that's moving joins all at once, and nobody raids a server nobody knows.
 */
export const RAID_ALERT = {
  windowSeconds: 60,
  /** At least: 15 joins in a minute. */
  min: 15,
  /** Or 5 % of the members, if that's more… */
  ratio: 0.05,
  /** …up to 100: a real raid on a big server doesn't go beyond that either. */
  max: 100,
  pauseSeconds: 3_600,
  graceSeconds: 86_400,
} as const;

/** How many joins in the window trigger the alert in a server of that size. */
export function raidAlertThreshold(memberCount: number): number {
  const relative = Math.ceil(Math.max(0, memberCount) * RAID_ALERT.ratio);
  return Math.min(RAID_ALERT.max, Math.max(RAID_ALERT.min, relative));
}

/** Whether some recent joins trigger a server's alert. */
export function triggersRaidAlert(
  input: {
    readonly enabled: boolean;
    /** The joins in the window, the current one included. */
    readonly joins: number;
    readonly members: number;
    readonly serverCreatedAt: number;
    /** Whether joins are already paused: there's nothing to pause. */
    readonly paused: boolean;
  },
  now: number = Date.now(),
): boolean {
  if (!input.enabled || input.paused) return false;
  if (input.serverCreatedAt + RAID_ALERT.graceSeconds * 1000 > now) return false;
  return input.joins >= raidAlertThreshold(input.members);
}

/**
 * The sliding window script in Valkey (a sorted set by each join's time): it removes what
 * has left the window, records the current one and says how many remain, in one go and
 * without two simultaneous joins stepping on each other. Valkey only counts: the pause is
 * written to Postgres.
 *
 * KEYS[1] = the key; ARGV = now (ms), window (ms), who joins.
 */
export const JOIN_WINDOW_SCRIPT = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
redis.call('ZADD', KEYS[1], now, ARGV[3] .. ':' .. ARGV[1])
redis.call('PEXPIRE', KEYS[1], window * 2)
return redis.call('ZCARD', KEYS[1])
`;

/** The key of a server's joins window. */
export function recentJoinsKey(guildId: string): string {
  return `raid:joins:${guildId}`;
}

// --- What's changed in Server settings › Security ---

/** A server's security settings as they travel (in `Server` and `GUILD_UPDATE`). */
export const serverSecuritySchema = z.object({
  verificationLevel: verificationLevelSchema,
  minAccountAgeSeconds: z.number().int().min(0),
  raidAlerts: z.boolean(),
});
export type ServerSecurity = z.infer<typeof serverSecuritySchema>;

/** What `PATCH /guilds/:id` changes of the server's security (all optional). */
export const securityChangesSchema = z.object({
  verificationLevel: verificationLevelSchema.optional(),
  minAccountAgeSeconds: z.literal(MIN_ACCOUNT_AGES).optional(),
  raidAlerts: z.boolean().optional(),
});

// --- What the errors say ---

/** `details` of `4060`: what's missing and, if it's waiting, until when (ISO). */
export const verificationDetailsSchema = z.object({
  verification: z.object({
    level: verificationLevelSchema,
    requirement: verificationLevelSchema.exclude(['none']),
    until: z.string().nullable(),
  }),
});

/** `details` of `4061`: the age required and when they'll be able to join (ISO). */
export const accountAgeDetailsSchema = z.object({
  minAccountAgeSeconds: z.number().int(),
  until: z.string(),
});

/** `details` of `4062`: until when they're paused (ISO), or `null` if forever. */
export const joinPauseDetailsSchema = z.object({
  until: z.string().nullable(),
});

/** Reads the `4060` one without trusting its shape (it comes from the network). */
export function parseVerificationDetails(
  details: unknown,
): z.infer<typeof verificationDetailsSchema>['verification'] | null {
  const parsed = verificationDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data.verification : null;
}

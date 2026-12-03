/**
 * Who can DM you (docs/02, who can message you; October 2026).
 *
 * The decision is pure and lives here so it can be tested without a database. The API
 * gathers the data (in order, and only what's needed: `apps/api/src/dm-privacy.ts`) and asks.
 */
import { z } from 'zod';

import { ErrorCode } from './error-codes.js';

/** Settings › Privacy › "Who can send you direct messages". */
export const whoCanDmSchema = z.enum(['everyone', 'mutual_servers', 'friends']);
export type WhoCanDm = z.infer<typeof whoCanDmSchema>;

/** What someone who hasn't touched the setting has: anyone can write to them, like in Discord. */
export const DEFAULT_WHO_CAN_DM: WhoCanDm = 'everyone';

/** Why someone can't be written to. */
export type DmClosedReason = 'blocked' | 'friends' | 'mutual_servers';

export interface DmContext {
  /** There's a block between the two, in either direction. */
  readonly blocked: boolean;
  readonly friends: boolean;
  /** The setting of whoever **receives**. */
  readonly setting: WhoCanDm;
  /**
   * They share some server (not DMs or groups). Only matters with `mutual_servers`. From 0.0.28
   * (R3) only a server where the receiver **allows DMs** (`guild_members.allow_dms`) counts.
   */
  readonly shareServer: boolean;
  /**
   * The other person has already written in this DM: whoever writes first accepts the
   * reply. When opening a new one, always `false`.
   */
  readonly alreadyWroteToYou: boolean;
}

/** `null` if they can be written to; otherwise, the reason. The order is docs/02's. */
export function dmClosedReason(ctx: DmContext): DmClosedReason | null {
  if (ctx.blocked) return 'blocked';
  if (ctx.friends) return null;
  if (ctx.setting === 'everyone') return null;
  if (ctx.setting === 'mutual_servers' && ctx.shareServer) return null;
  if (ctx.alreadyWroteToYou) return null;
  return ctx.setting;
}

/**
 * A DM with a bot (Klang 0.0.25, docs/02 "DMs de bots"; docs/12, 11.4), in either direction:
 * only if they **share a server** and the person's "Who can send you direct messages" lets it
 * (`mutual_servers` or `everyone`; with `friends`, never: a bot has no friends). A block, as with
 * anyone. Two bots never talk by DM. No "they already wrote to you" exception: the rule is the
 * same both ways, so a reply is never what opens it.
 */
export function botDmClosedReason(ctx: {
  readonly blocked: boolean;
  /** Both ends are bots. */
  readonly bothBots: boolean;
  /** The setting of the person (the end that isn't a bot). */
  readonly setting: WhoCanDm;
  /**
   * They share some server (not DMs or groups); the verification level doesn't apply to bots.
   * From 0.0.28 (R3), only a server where the person allows DMs counts, as for anyone.
   */
  readonly shareServer: boolean;
}): DmClosedReason | null {
  if (ctx.blocked) return 'blocked';
  if (ctx.bothBots || ctx.setting === 'friends') return 'friends';
  return ctx.shareServer ? null : 'mutual_servers';
}

/**
 * Message requests (Klang 0.0.28, R2; docs/02, "Perfil y privacidad", `request_since`):
 * Settings › Privacy › "Message requests". On by default, for everyone (Q4).
 */
export const DEFAULT_MESSAGE_REQUESTS = true;

export interface DmRequestContext {
  /**
   * This message is the **first** of the DM: it has none yet. A DM that already has messages
   * never moves to the requests (Q4: only new DMs; those from before 0.0.28 stay where they
   * are), and once the first one decided, the rest follow it (`request_since` is already set,
   * or it isn't). Being new also means the receiver has never written in it.
   */
  readonly firstMessage: boolean;
  readonly friends: boolean;
  /** The receiver's "Message requests" (`user_settings.message_requests`). */
  readonly messageRequests: boolean;
  /** The receiver's "Who can send you direct messages". */
  readonly setting: WhoCanDm;
  /** They share a server where the receiver **allows** DMs (`allow_dms = true`). */
  readonly sharesServerAllowingDms: boolean;
  /** They share a server where the receiver **doesn't** allow DMs (`allow_dms = false`, R3). */
  readonly sharesServerRefusingDms: boolean;
}

/**
 * Whether a message that **can** be sent (`dmClosedReason` said `null`) puts the DM in the
 * receiver's requests (`request_since` on their row). Only the first message of a new DM from
 * someone who isn't their friend:
 * - with "Message requests" on, always;
 * - with it off, only in the Q1 case: "Who can send you direct messages: everyone", and their
 *   only link is a server where the receiver turned DMs off (R3). With `mutual_servers` that
 *   server doesn't count and `dmClosedReason` already refused it; with `friends` too.
 *
 * Bots go through the same rule (they're nobody's friend); a group never does (it isn't a DM).
 */
export function dmGoesToRequests(ctx: DmRequestContext): boolean {
  if (!ctx.firstMessage || ctx.friends) return false;
  if (ctx.messageRequests) return true;
  return ctx.setting === 'everyone' && ctx.sharesServerRefusingDms && !ctx.sharesServerAllowingDms;
}

/** The API's error code for each reason. */
export const DM_CLOSED_ERROR_CODES = {
  blocked: ErrorCode.BLOCKED_BY_USER,
  friends: ErrorCode.NOT_FRIENDS,
  mutual_servers: ErrorCode.NO_MUTUAL_SERVER,
} as const satisfies Record<DmClosedReason, ErrorCode>;

/**
 * The body of `PUT /users/@me/guilds/:guildId/privacy` (Klang 0.0.28, R3): the server menu's
 * "Privacy › Allow direct messages from server members". Closed: nothing else travels.
 */
export const guildPrivacyRequestSchema = z.strictObject({ allowDms: z.boolean() });
export type GuildPrivacyRequest = z.infer<typeof guildPrivacyRequestSchema>;

/**
 * The door everything that asks "can they?" goes through.
 *
 * The client hides buttons; here is where it's decided. No route checks
 * permissions on its own: they all call one of these three functions, because the day
 * someone invents their own check is the day they forget a case.
 */
import {
  permissionsWhenBlocked,
  resolvePermissions,
  resolveChannelAccess,
  schema,
  and,
  eq,
} from '@klang/db';
import {
  BLOCKED_LOSES,
  ErrorCode,
  VERIFICATION_GATED_PERMISSIONS,
  Permission,
  isTimedOut,
  isVerificationExempt,
  has,
  pendingVerification,
  permissionsValidUntil,
  type VerificationSubject,
  type MemberContext,
  type DmClosedReason,
  type Role,
} from '@klang/shared';

import { AccessCache, registerCache } from './access-cache.js';
import { db } from './db.js';
import { dmClosedError, dmClosedReasonBetween } from './dm-privacy.js';
import { ApiError } from './errors.js';
import { isGuildSuspended } from './validity.js';

export interface ChannelAccess {
  readonly channel: typeof schema.channels.$inferSelect;
  /**
   * Only in a thread (docs/02, threads): the channel it hangs from. Its permissions are the
   * thread's (already in `permissions`), and so are its slowmode and its AutoMod exemptions.
   */
  readonly parent: typeof schema.channels.$inferSelect | null;
  readonly guildId: bigint;
  /** Server, DM or group. */
  readonly guildType: 'dm' | 'group' | 'server';
  readonly permissions: bigint;
  readonly member: MemberContext;
  /** Only in a DM: why the other user can't be written to, or `null`. */
  readonly dmClosed: DmClosedReason | null;
  /**
   * Only in a DM that either of the two has closed in their list (docs/02, closing a DM):
   * the other user. It doesn't block anything: it says the next message has to reopen it.
   */
  readonly reopenDmWith: bigint | null;
  /**
   * Klang 0.0.28 (R2): only in a DM that is in the requester's message requests, the other user.
   * It doesn't block anything: the next message they send accepts it (docs/02, `request_since`).
   * Optional so the accesses built by hand (a webhook's) needn't say it.
   */
  readonly acceptRequestWith?: bigint | null;
  /**
   * Only in a DM: the other member (0.0.26: the commands of a bot are used in the DM with it).
   * Optional so the accesses built by hand (a webhook's) needn't say it.
   */
  readonly dmOtherUserId?: bigint | null;
  /**
   * Only in a server with a verification level and for whoever isn't exempt (docs/04,
   * verification level): what's needed to check it **on every request**, with the
   * time at that moment. That way the cache stores the data and not the answer, and a wait
   * that ends (the 10 minutes) is noticed without anyone invalidating anything. `null`:
   * there's nothing to check.
   */
  readonly verification: VerificationSubject | null;
}

/**
 * What someone can do in a conversation channel, kept for a few seconds in memory
 * (access-cache.ts, docs/04, cache): only what came out fine and, in a DM, only if
 * it's open. It's invalidated by the events that change access (gateway.ts).
 */
const conversationCache = registerCache(new AccessCache<ChannelAccess>());

/**
 * Checks that a channel can be seen, and returns the permissions one has inside.
 *
 * Whoever can't see it gets "unknown channel" and not "you don't have permission":
 * confirming it exists is already leaking something to someone who shouldn't even know
 * about it.
 *
 * Always against Postgres (in a single query, `resolveChannelAccess`): it's what the
 * routes that change the channel and need its up-to-date row use. Conversation stuff goes
 * through the cache first (`requireConversationAccess`).
 */
export async function requireChannelAccess(
  channelId: bigint,
  userId: bigint,
): Promise<ChannelAccess> {
  return resolveAccess(channelId, userId, conversationCache.generation);
}

/**
 * The checks, in the usual order and each with the same 404: the channel exists, its
 * server isn't suspended, the requester is a member, in a DM whether it's closed is
 * checked, and without `VIEW_CHANNEL` there's nothing. They used to be six queries in a
 * row; now one, plus the closed one in DMs.
 */
async function resolveAccess(
  channelId: bigint,
  userId: bigint,
  generation: number,
): Promise<ChannelAccess> {
  const data = await resolveChannelAccess(db, { channelId, userId });

  if (!data) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  const { channel } = data;
  // A server suspended by the staff (phase 6) doesn't exist for anyone.
  if (await isGuildSuspended(channel.guildId)) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

  // Not a member, or the server has no @everyone (corrupt): for them it doesn't exist.
  if (!data.resolved) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

  // Only in DMs: in a server a block doesn't remove permissions, and asking it on every
  // message of every channel would mean paying for it a million times a day for nothing.
  const dmClosed =
    data.otherDmMember === null
      ? null
      : await dmClosedReasonBetween(userId, data.otherDmMember, channelId);
  const permissions =
    dmClosed === null ? data.resolved.permissions : permissionsWhenBlocked(data.resolved);

  // Without VIEW_CHANNEL the channel doesn't exist for this user, even if they're a member
  // of the server. It's the rule that holds private channels up (docs/04).
  if (!has(permissions, Permission.VIEW_CHANNEL)) {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }

  // The server's verification level: the owner, ADMINISTRATOR and anyone with some role
  // don't go through it (docs/04). The rest comes from the same access query.
  const exempt =
    data.verification === null ||
    isVerificationExempt({
      isOwner: data.resolved.guild.ownerId === userId.toString(),
      roles: data.resolved.member.roles.length,
      permissions,
    });

  const access: ChannelAccess = {
    channel,
    parent: data.parent,
    guildId: channel.guildId,
    guildType: data.resolved.guild.type,
    permissions,
    member: data.resolved.member,
    dmClosed,
    reopenDmWith: data.closedBySomeone ? data.otherDmMember : null,
    acceptRequestWith: data.inOwnRequests ? data.otherDmMember : null,
    dmOtherUserId: data.otherDmMember,
    verification: exempt ? null : data.verification,
  };

  // A closed DM isn't stored: it opens as soon as the other user writes, and that doesn't
  // notify anyone. It's the rare case; it's checked again every time.
  if (dmClosed === null) {
    conversationCache.set(
      {
        channelId,
        userId,
        guildId: channel.guildId,
        dmOtherUserId: data.otherDmMember,
        value: access,
        // A timed-out user's entry is valid until it ends: afterwards they can again
        // without anyone notifying.
        until: permissionsValidUntil(data.resolved.member),
      },
      generation,
    );
  }
  return access;
}

/**
 * The same, also requiring a specific permission inside the channel.
 *
 * In a closed DM, what's missing is explained with its reason (`4002`, `4003` or `4009`)
 * and not with a "you don't have permission" that doesn't say what to do (docs/02, who can message
 * you).
 */
export async function requireChannelPermission(
  channelId: bigint,
  userId: bigint,
  permission: bigint,
): Promise<ChannelAccess> {
  return assertPermission(await requireChannelAccess(channelId, userId), permission);
}

/** Requires a permission on an already resolved access, with the same errors as `requireChannelPermission`. */
export function assertPermission(access: ChannelAccess, permission: bigint): ChannelAccess {
  if (!has(access.permissions, permission)) {
    if (access.dmClosed !== null && (permission & WHAT_CLOSES_A_DM) !== 0n) {
      throw dmClosedError(access.dmClosed);
    }
    throw missingPermissionError(access.member);
  }
  // Writing and reacting also require the server's verification level (docs/04).
  // After the permission: if they couldn't anyway, that's what they're told.
  if ((permission & VERIFICATION_GATED_PERMISSIONS) !== 0n) assertVerification(access);

  return access;
}

/**
 * That the caller meets the server's verification level, or 403 `4060` with what's
 * missing and until when (docs/04, verification level). No queries: the data comes
 * with the access. Used by `assertPermission` (writing, reacting) and by the routes that are
 * also writing without requiring `SEND_MESSAGES`: opening a ticket, pressing a role panel
 * and setting a voice channel's status.
 */
export function assertVerification(access: ChannelAccess, now: number = Date.now()): void {
  if (access.verification === null) return;
  const pending = pendingVerification(access.verification, now);
  if (pending === null) return;
  throw new ApiError(ErrorCode.VERIFICATION_REQUIRED, 403, {
    verification: {
      level: access.verification.level,
      requirement: pending.requirement,
      until: pending.until === null ? null : new Date(pending.until).toISOString(),
    },
  });
}

/**
 * The missing-permission error. A timed-out user is told they are and until when
 * (`4010`, docs/04, timeouts), not a `4001` that explains nothing: almost everything they
 * can't do is because of that, and their client shows them how long is left.
 */
export function missingPermissionError(member: MemberContext): ApiError {
  if (isTimedOut(member) && member.timedOutUntil != null) {
    return new ApiError(ErrorCode.MEMBER_TIMED_OUT, 403, {
      until: new Date(member.timedOutUntil).toISOString(),
    });
  }
  return new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
}

export interface GuildAccess {
  readonly permissions: bigint;
  readonly member: MemberContext;
  readonly ownerId: string | null;
  /** Needed for the hierarchy checks, which recompute permissions. */
  readonly everyoneRole: Role;
}

/**
 * Checks that one belongs to the server and returns what can be done in it.
 *
 * Without requiring any specific permission: it's what read-only routes use and what any
 * hierarchy check over another user needs.
 */
export async function requireGuildMembership(
  guildId: bigint,
  userId: bigint,
): Promise<GuildAccess> {
  const [membership] = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);

  if (!membership) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  if (await isGuildSuspended(guildId)) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  const resolved = await resolvePermissions(db, { userId, guildId });
  if (!resolved) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  return {
    permissions: resolved.permissions,
    member: resolved.member,
    ownerId: resolved.guild.ownerId,
    everyoneRole: resolved.guild.everyoneRole,
  };
}

/** A server-level permission, without a channel: managing roles, banning, audit. */
export async function requireGuildPermission(
  guildId: bigint,
  userId: bigint,
  permission: bigint,
): Promise<GuildAccess> {
  const access = await requireGuildMembership(guildId, userId);

  if (!has(access.permissions, permission)) throw missingPermissionError(access.member);

  return access;
}

/** What's lost in a closed DM (docs/04): writing, calling and pinning. */
const WHAT_CLOSES_A_DM: bigint = BLOCKED_LOSES;

/**
 * The same as `requireChannelAccess`, for what happens in a conversation: reading,
 * writing, reacting, pinning, "is typing" and read state.
 *
 * Text channels **and voice channels** have a conversation (docs/05, text in voice channels): the
 * voice channel is also its chat, with the same id and the text permissions evaluated on it. A
 * category doesn't: for it, "unknown channel".
 *
 * It goes through the cache first: it's every message's path (docs/01, a message's path).
 */
export async function requireConversationAccess(
  channelId: bigint,
  userId: bigint,
): Promise<ChannelAccess> {
  return withConversation(await cachedAccess(channelId, userId));
}

/** `requireChannelPermission` in a channel with a conversation (text or voice). */
export async function requireConversationPermission(
  channelId: bigint,
  userId: bigint,
  permission: bigint,
): Promise<ChannelAccess> {
  return withConversation(assertPermission(await cachedAccess(channelId, userId), permission));
}

/**
 * The stored access if there is one and, if not, resolved against Postgres (and stored).
 * What's always asked is whether the server is suspended: it's Valkey, and the staff
 * decides it at any moment.
 */
async function cachedAccess(channelId: bigint, userId: bigint): Promise<ChannelAccess> {
  const stored = conversationCache.get(channelId, userId);
  if (!stored) return resolveAccess(channelId, userId, conversationCache.generation);

  if (await isGuildSuspended(stored.guildId)) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return stored;
}

/**
 * Someone's access to a channel (a category too) through the same cache, or `null` where they'd
 * get a 404 (it doesn't exist, isn't visible, they aren't in, the server is suspended). For
 * what asks about someone who isn't the caller, or about a channel an option names: a bot's
 * view of the channel where its command is used, and the channels a command's options name
 * (0.0.26, interactions.ts). Any other error goes up.
 */
export async function channelAccessOrNull(
  channelId: bigint,
  userId: bigint,
): Promise<ChannelAccess | null> {
  try {
    return await cachedAccess(channelId, userId);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * For what only a server's own channels have (overwrites, invites): a thread has neither
 * (docs/02, threads), so for those routes it's an unknown channel.
 */
export function notAThread(access: ChannelAccess): ChannelAccess {
  if (access.channel.type === 'thread') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return access;
}

function withConversation(access: ChannelAccess): ChannelAccess {
  if (access.channel.type === 'category') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return access;
}

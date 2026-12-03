/**
 * Moderating a server's members, with an explicit actor (docs/12, 12.2; docs/02, domain
 * services): kicking, banning and lifting a ban, the ban list, timeouts, nicknames and giving or
 * taking roles. The same pattern as the message services (messages.ts): each function does here,
 * and only here, what used to live in the `/api/v1` handlers (the permission, the hierarchy, the
 * owner, the managed role, Postgres, the audit log, the events and the accessory bits), and
 * `/api/v1` and `/api/v10` call the same functions.
 *
 * A bot goes through exactly the same checks as a person (it's a member, with its managed role).
 * The differences are written here, never in a route:
 *
 * - **No escalation when giving roles** (docs/04, bots): a bot can't give anyone a role with a
 *   permission it doesn't have itself. Installing it never escalates, and neither does what it
 *   does afterwards. A person keeps the hierarchy rule alone, as in Discord (and as before).
 * - **The reason** of the audit log: a bot sends it with `X-Audit-Log-Reason`, also for kicks,
 *   unbans and roles (`changes.reason`). The app doesn't send one there, so `/api/v1` writes the
 *   same rows as before.
 * - **Not finding the member, or the ban**, throws `UnknownMemberError` and `UnknownBanError`,
 *   which `/api/v1` answers as it always did and `/api/v10` as Discord's `10007` and `10026`.
 */
import { and, asc, desc, eq, gt, lt, schema } from '@klang/db';
import { GatewayEvent, type GuildBanPayload } from '@klang/protocol';
import {
  ErrorCode,
  Permission,
  canActOn,
  canManageRole,
  type GuildMember,
  type PublicUser,
} from '@klang/shared';

import { afterMemberRemoved } from '../applications.js';
import { membersWithGuildPermission } from '../audience.js';
import { activeBan } from '../bans.js';
import { db } from '../db.js';
import { ApiError, UnknownBanError, UnknownMemberError } from '../errors.js';
import { invalidatePermissions, publishToGuild, publishToUser } from '../gateway.js';
import { changeNickname } from '../nicknames.js';
import {
  requireGuildMembership,
  requireGuildPermission,
  type GuildAccess,
} from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { toPublicUser } from '../serializers.js';
import { assertNoEscalation, audit, banMember, kickMember, memberOf, roleOf } from '../servers.js';
import { countBan, countKick } from '../stats/count.js';
import { assertCanTimeout, timeoutMember } from '../timeout.js';
import { removeFromVoice } from '../voice.js';

import type { Actor, ServiceContext } from './actor.js';
import { reasonChange, type AuditReason } from './audit-reason.js';

export type { AuditReason } from './audit-reason.js';

/**
 * That the guild is a server, or 404 (`UNKNOWN_GUILD`).
 *
 * DMs and groups are guilds too (docs/02), and a group's owner has `MANAGE_GUILD` and
 * `KICK_MEMBERS` (docs/04). Without this, the server routes let them do what in a group has
 * its own path (and its own events): deleting it whole, changing its icon or kicking someone
 * without anyone noticing.
 */
export async function requireServer(guildId: bigint): Promise<void> {
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
}

function contextOf(access: Pick<GuildAccess, 'ownerId' | 'everyoneRole'>) {
  return { type: 'server' as const, ownerId: access.ownerId, everyoneRole: access.everyoneRole };
}

/**
 * What kicking and banning have in common: the permission, the hierarchy and that the other
 * one exists.
 *
 * It's together and not repeated in each action because they're exactly the same three checks,
 * and separating them is how one gets left undone in one of the two.
 */
async function moderate(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  permission: bigint,
): Promise<void> {
  const access = await requireGuildPermission(guildId, actor.userId, permission);
  // In a group someone is removed through its route, which notifies everyone (conversations.ts).
  await requireServer(guildId);
  const target = await requireGuildMembership(guildId, targetId).catch(() => {
    throw new UnknownMemberError(ErrorCode.UNKNOWN_GUILD);
  });

  if (!canActOn(access.member, target.member, contextOf(access), permission)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
}

// --- Kicking and banning ---

/**
 * Kicks someone out: `KICK_MEMBERS`, above them in the hierarchy and never the owner. A bot
 * kicked goes with its installation and its managed role, as when removing it (0.0.25).
 */
export async function kickMemberAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  options: AuditReason = {},
): Promise<void> {
  await moderate(actor, guildId, targetId, Permission.KICK_MEMBERS);

  await kickMember(guildId, targetId);
  // A bot (0.0.25): its installation and managed role go too, as when removing it.
  await afterMemberRemoved(guildId, targetId);
  countKick(guildId, actor.userId);
  await removeFromVoice(guildId.toString(), targetId.toString());
  const reason = reasonChange(options.reason);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'member_kick',
    targetId,
    ...(Object.keys(reason).length === 0 ? {} : { changes: reason }),
  });

  await invalidatePermissions(guildId, targetId);
  await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_REMOVE, {
    guildId: guildId.toString(),
    userId: targetId.toString(),
  });
  await publishToUser(targetId, GatewayEvent.GUILD_DELETE, { id: guildId.toString() });
}

/**
 * Who learns of a ban: whoever can ban (`BAN_MEMBERS`) and, from 0.0.25, whoever reads the audit
 * log (`VIEW_AUDIT_LOG`), where the ban is written anyway with who and why. Logging bots ask for
 * the second and not the first. `'everyone'` if `@everyone` has either; `'too-many'` if there are
 * more than can be named.
 */
async function banAudience(guildId: bigint): Promise<bigint[] | 'everyone' | 'too-many'> {
  const [banners, auditors] = await Promise.all([
    membersWithGuildPermission(guildId, Permission.BAN_MEMBERS),
    membersWithGuildPermission(guildId, Permission.VIEW_AUDIT_LOG),
  ]);
  if (banners === 'everyone' || auditors === 'everyone') return 'everyone';
  if (banners === 'too-many' || auditors === 'too-many') return 'too-many';
  return [...new Set([...banners, ...auditors])];
}

/**
 * A ban or an unban, only to whoever can see the bans (`banAudience`, docs/03): the list of bans
 * is for moderators (docs/09, the 0.0.22 review). If `@everyone` can see them, to the whole
 * server; if they're too many to name, to nobody: no client needs it, the list is read with
 * `GET /guilds/:id/bans`.
 *
 * It carries the banned user (0.0.25, docs/03): a bot's `GUILD_BAN_ADD` and `GUILD_BAN_REMOVE`
 * need it, and the person is no longer in the server for the bot gateway to know who it was.
 */
async function announceBan(
  guildId: bigint,
  event: typeof GatewayEvent.GUILD_BAN_ADD | typeof GatewayEvent.GUILD_BAN_REMOVE,
  userId: bigint,
): Promise<void> {
  const moderators = await banAudience(guildId);
  if (moderators === 'too-many') return;
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  const data: GuildBanPayload = {
    guildId: guildId.toString(),
    userId: userId.toString(),
    ...(user === undefined ? {} : { user: toPublicUser(user) }),
  };
  if (moderators === 'everyone') {
    await publishToGuild(guildId, event, data);
    return;
  }
  for (const moderator of moderators) await publishToUser(moderator, event, data);
}

/** What a ban carries: the reason (the list shows it) and, in Klang, until when. */
export interface BanInput {
  readonly reason: string | null;
  readonly expiresAt: Date | null;
}

/**
 * Bans someone who's in the server: `BAN_MEMBERS`, above them and never the owner. Records it,
 * takes them out (with their tickets, from voice and, if it's a bot, with its installation),
 * writes the audit log and tells the server, the moderators and them.
 */
export async function banMemberAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  input: BanInput,
): Promise<void> {
  await moderate(actor, guildId, targetId, Permission.BAN_MEMBERS);

  await removeFromVoice(guildId.toString(), targetId.toString());
  await banMember({
    guildId,
    userId: targetId,
    moderatorId: actor.userId,
    reason: input.reason,
    expiresAt: input.expiresAt,
  });
  // A bot (0.0.25): its installation and managed role go too.
  await afterMemberRemoved(guildId, targetId);
  countBan(guildId, actor.userId);

  await audit({
    guildId,
    actorId: actor.userId,
    action: 'member_ban',
    targetId,
    ...(input.reason == null ? {} : { changes: { reason: { before: null, after: input.reason } } }),
  });

  // Without invalidating, the gateway would keep serving them the cached permissions for up
  // to five minutes: a banned user reading the general channel during that time.
  await invalidatePermissions(guildId, targetId);
  await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_REMOVE, {
    guildId: guildId.toString(),
    userId: targetId.toString(),
  });
  await announceBan(guildId, GatewayEvent.GUILD_BAN_ADD, targetId);
  await publishToUser(targetId, GatewayEvent.GUILD_DELETE, { id: guildId.toString() });
}

/**
 * Lifts a ban: `BAN_MEMBERS`. Without `requireBan` (the app), lifting one that isn't there
 * still writes the audit row and the event, as always; with it (a bot), it's `UnknownBanError`
 * and nothing is written.
 */
export async function unbanMemberAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  options: AuditReason & { readonly requireBan?: boolean } = {},
): Promise<void> {
  await requireGuildPermission(guildId, actor.userId, Permission.BAN_MEMBERS);

  const lifted = await db
    .delete(schema.bans)
    .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, targetId)))
    .returning({ userId: schema.bans.userId });
  if (lifted.length === 0 && options.requireBan === true) throw new UnknownBanError();

  const reason = reasonChange(options.reason);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'member_unban',
    targetId,
    ...(Object.keys(reason).length === 0 ? {} : { changes: reason }),
  });

  await announceBan(guildId, GatewayEvent.GUILD_BAN_REMOVE, targetId);
}

/** A ban as the lists read it: the row and who. */
export interface BanEntry {
  readonly ban: typeof schema.bans.$inferSelect;
  readonly user: PublicUser;
}

/** The most a ban list gives in one go (Discord's maximum too). */
export const MAX_BANS_PAGE = 1000;

/**
 * The server's bans in force (an expired one no longer prevents joining, bans.ts), by user id:
 * `BAN_MEMBERS`. With `after`, the next ones up; with `before`, the ones right below (still in
 * ascending order), as Discord's list. By the primary key `(guild_id, user_id)`.
 */
export async function listBansAs(
  actor: Actor,
  guildId: bigint,
  page: { readonly before?: bigint; readonly after?: bigint; readonly limit?: number } = {},
): Promise<BanEntry[]> {
  await requireGuildPermission(guildId, actor.userId, Permission.BAN_MEMBERS);

  const limit = Math.min(page.limit ?? MAX_BANS_PAGE, MAX_BANS_PAGE);
  const backwards = page.before !== undefined && page.after === undefined;
  const rows = await db
    .select({ ban: schema.bans, user: schema.users })
    .from(schema.bans)
    .innerJoin(schema.users, eq(schema.users.id, schema.bans.userId))
    .where(
      and(
        eq(schema.bans.guildId, guildId),
        activeBan(),
        page.after === undefined ? undefined : gt(schema.bans.userId, page.after),
        page.before === undefined ? undefined : lt(schema.bans.userId, page.before),
      ),
    )
    .orderBy(backwards ? desc(schema.bans.userId) : asc(schema.bans.userId))
    .limit(limit);
  if (backwards) rows.reverse();
  return rows.map(({ ban, user }) => ({ ban, user: toPublicUser(user) }));
}

/** One ban in force, or `UnknownBanError`: `BAN_MEMBERS`. */
export async function getBanAs(actor: Actor, guildId: bigint, targetId: bigint): Promise<BanEntry> {
  await requireGuildPermission(guildId, actor.userId, Permission.BAN_MEMBERS);
  const [row] = await db
    .select({ ban: schema.bans, user: schema.users })
    .from(schema.bans)
    .innerJoin(schema.users, eq(schema.users.id, schema.bans.userId))
    .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, targetId), activeBan()))
    .limit(1);
  if (!row) throw new UnknownBanError();
  return { ban: row.ban, user: toPublicUser(row.user) };
}

// --- Timeouts and nicknames ---

/**
 * Times someone out until `until` (or lifts it with `null`): `MODERATE_MEMBERS`, above them,
 * never the owner nor an administrator (docs/04, timeouts), and the timeout bucket. Returns
 * their member entry, which is also what reaches everyone through the gateway.
 */
export async function timeoutMemberAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  until: Date | null,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<GuildMember> {
  await assertCanTimeout(guildId, actor.userId, targetId);
  await ctx.rateLimit(BUCKETS.timeout, actor.userId.toString());

  const member = await timeoutMember({
    guildId,
    userId: targetId,
    until,
    reason: options.reason ?? null,
    actorId: actor.userId,
  });
  if (!member) throw new UnknownMemberError(ErrorCode.UNKNOWN_USER);
  return member;
}

/**
 * Changes a nickname (one's own with `CHANGE_NICKNAME`, someone else's with `MANAGE_NICKNAMES`
 * and above them; docs/04), with the nickname bucket per server and actor. `null` removes it.
 */
export async function changeNicknameAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  nick: string | null,
  ctx: ServiceContext,
): Promise<GuildMember> {
  await ctx.rateLimit(BUCKETS.nickname, `${guildId.toString()}:${actor.userId.toString()}`);
  return changeNickname({
    guildId,
    actorId: actor.userId,
    targetId,
    nick,
    log: ctx.log,
  });
}

// --- Roles ---

/**
 * Whether the actor can give or take this role (already read): not `@everyone`, not a bot's
 * managed role, below the actor's highest (or the actor is the owner) and, for a bot giving it,
 * no permission the bot doesn't have (no escalation, docs/04).
 */
function assertCanAssign(
  actor: Actor,
  access: GuildAccess,
  role: Awaited<ReturnType<typeof roleOf>>,
  giving: boolean,
): void {
  if (role.isEveryone) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      role: 'Everyone has the @everyone role, so it isn’t assigned.',
    });
  }
  // A bot's managed role (0.0.25, docs/04): it's its bot's, nobody else's, and it isn't taken
  // away from it while it's in.
  if (role.applicationId !== null) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      role: 'A bot’s role is only for that bot.',
    });
  }

  if (
    !canManageRole(access.member, contextOf(access), {
      id: role.id.toString(),
      permissions: role.permissions,
      position: role.position,
    })
  ) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }

  // A bot doesn't hand out what its installation didn't give it (docs/04, bots): a role below
  // its own can still carry more permissions than it has.
  if (actor.kind === 'bot' && giving) assertNoEscalation(access.permissions, role.permissions);
}

/** The role changes of one member, after writing them: the audit log, the caches, the event. */
async function afterRolesChanged(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  changes: readonly { readonly roleId: bigint; readonly removed: boolean }[],
  reason: string | null | undefined,
): Promise<GuildMember | null> {
  for (const change of changes) {
    await audit({
      guildId,
      actorId: actor.userId,
      action: 'member_role_update',
      targetId,
      changes: {
        role: {
          before: change.removed ? change.roleId.toString() : null,
          after: change.removed ? null : change.roleId.toString(),
        },
        ...reasonChange(reason),
      },
    });
  }

  // Only that user's permissions change: only their view is rebuilt.
  // The rest learn it through the GUILD_MEMBER_UPDATE, which is what paints their color.
  await invalidatePermissions(guildId, targetId);
  const member = await memberOf(guildId, targetId);
  if (member) await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, member);
  return member;
}

/**
 * Gives (or takes, with `remove`) one role to a member: `MANAGE_ROLES` and the role below the
 * actor's highest. Giving one they already have, or taking one they don't, writes the same as
 * before (the audit row and the event).
 */
export async function setMemberRoleAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  roleId: bigint,
  remove: boolean,
  options: AuditReason = {},
): Promise<void> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  await requireGuildMembership(guildId, targetId).catch(() => {
    throw new UnknownMemberError(ErrorCode.UNKNOWN_GUILD);
  });

  const role = await roleOf(guildId, roleId);
  assertCanAssign(actor, access, role, !remove);

  if (remove) {
    await db
      .delete(schema.memberRoles)
      .where(
        and(
          eq(schema.memberRoles.guildId, guildId),
          eq(schema.memberRoles.userId, targetId),
          eq(schema.memberRoles.roleId, roleId),
        ),
      );
  } else {
    await db
      .insert(schema.memberRoles)
      .values({ guildId, userId: targetId, roleId })
      .onConflictDoNothing();
  }

  await afterRolesChanged(actor, guildId, targetId, [{ roleId, removed: remove }], options.reason);
}

/**
 * Sets a member's whole list of roles (Discord's `PATCH …/members/{user}` with `roles`): what's
 * new is given and what's missing is taken, each one checked as if it were given or taken
 * alone, all checked before anything is written, and written in one transaction. A role they
 * keep isn't checked (nor is `@everyone`, which isn't in anybody's list). Nothing changes, no
 * audit row nor event.
 */
export async function setMemberRolesAs(
  actor: Actor,
  guildId: bigint,
  targetId: bigint,
  roleIds: readonly bigint[],
  options: AuditReason = {},
): Promise<GuildMember | null> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  await requireGuildMembership(guildId, targetId).catch(() => {
    throw new UnknownMemberError(ErrorCode.UNKNOWN_GUILD);
  });

  const current = await db
    .select({ roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, targetId)))
    .limit(1000);
  const had = new Set(current.map((row) => row.roleId));
  const wanted = new Set(roleIds);
  const added = [...wanted].filter((id) => !had.has(id));
  const removed = [...had].filter((id) => !wanted.has(id));

  for (const roleId of added) assertCanAssign(actor, access, await roleOf(guildId, roleId), true);
  for (const roleId of removed) {
    assertCanAssign(actor, access, await roleOf(guildId, roleId), false);
  }
  if (added.length === 0 && removed.length === 0) return memberOf(guildId, targetId);

  await db.transaction(async (tx) => {
    for (const roleId of removed) {
      await tx
        .delete(schema.memberRoles)
        .where(
          and(
            eq(schema.memberRoles.guildId, guildId),
            eq(schema.memberRoles.userId, targetId),
            eq(schema.memberRoles.roleId, roleId),
          ),
        );
    }
    if (added.length > 0) {
      await tx
        .insert(schema.memberRoles)
        .values(added.map((roleId) => ({ guildId, userId: targetId, roleId })))
        .onConflictDoNothing();
    }
  });

  return afterRolesChanged(
    actor,
    guildId,
    targetId,
    [
      ...removed.map((roleId) => ({ roleId, removed: true })),
      ...added.map((roleId) => ({ roleId, removed: false })),
    ],
    options.reason,
  );
}

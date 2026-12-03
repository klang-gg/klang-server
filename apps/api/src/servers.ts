/**
 * Servers: creating, channels, roles, overwrites, invites, moderation.
 *
 * Everything that changes something here leaves a trace in `audit_logs`. It isn't
 * decoration: in a community, the question always asked is "who did this?", and without
 * the log the answer is looking at the database by hand.
 */
import { randomInt } from 'node:crypto';

import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  or,
  overtureOf,
  everyonePermissionsIn,
  schema,
  securityOf,
  sql,
  ne,
} from '@klang/db';
import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  ErrorCode,
  INVITE_ALPHABET,
  INVITE_LENGTH,
  MAX_CHANNELS_PER_GUILD,
  MAX_VOICE_PEOPLE_IN_INVITE,
  MAX_ROLES_PER_GUILD,
  MAX_SERVERS_PER_USER,
  flattenInheritance,
  templateBlocks,
  Permission,
  canActOn,
  canManageRole,
  generate,
  getEntitlements,
  has,
  highestPosition,
  normalizeChannelName,
  type CreateChannelInput,
  type CreateInviteInput,
  type CreateRoleInput,
  type GuildContext,
  type GuildMember,
  type Language,
  type Invite,
  type MemberContext,
  type ImportPlan,
  type ServerTemplate,
  type ServerMeta,
  type UpdateChannelInput,
  type InvitePreview,
} from '@klang/shared';

import { disposeChannelAttachmentsInBackground } from './attachment-disposal.js';
import { announceAuditEntryInBackground } from './audit-events.js';
import { deleteAllMemberImages, deleteMemberImages } from './avatars.js';
import { isBanned } from './bans.js';
import { announceSubscription } from './billing.js';
import { customInviteGuild, incrementCustomInviteUses } from './custom-invite.js';
import { db } from './db.js';
import { deleteEmojiImages } from './emojis.js';
import { ApiError } from './errors.js';
import { endGuildPaidTiers } from './guild-paid-tiers.js';
import { entitlementsInGuild } from './limits.js';
import { onlineCountIn } from './online-count.js';
import { requireChannelPermission } from './permissions.js';
import { assertCanJoin } from './raid-protection.js';
import { toPublicUser } from './serializers.js';
import { deleteStickerImages } from './stickers.js';
import { announceClosedTickets, closeLeaverTickets } from './tickets/on-leave.js';
import { isGuildSuspended } from './validity.js';
import { guildVoiceStates } from './voice.js';

export type AuditAction = (typeof schema.auditAction.enumValues)[number];

/** One line in the audit log. It's written inside the same transaction as the change. */
export async function audit(input: {
  guildId: bigint;
  /** Who did it; `null` if the system did it (the raid alert, docs/02). */
  actorId: bigint | null;
  action: AuditAction;
  targetId?: bigint | undefined;
  changes?: Record<string, { before: unknown; after: unknown }> | undefined;
}): Promise<void> {
  const id = generate();
  await db.insert(schema.auditLogs).values({
    id,
    guildId: input.guildId,
    actorId: input.actorId,
    action: input.action,
    targetId: input.targetId ?? null,
    changes: input.changes ?? null,
  });
  // To the bots that read the log, live (0.0.28, U6), in the background.
  announceAuditEntryInBackground({
    guildId: input.guildId.toString(),
    id: id.toString(),
    actorId: input.actorId?.toString() ?? null,
    action: input.action,
    targetId: input.targetId?.toString() ?? null,
    changes: input.changes ?? null,
  });
}

/** What's the same for everyone in a server: it goes in `GUILD_UPDATE`. */
export async function serverMetaOf(guildId: bigint): Promise<ServerMeta> {
  const [guild] = await db
    .select()
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  return {
    id: guild.id.toString(),
    name: guild.name ?? '',
    iconUrl: guild.iconUrl,
    bannerUrl: guild.bannerUrl,
    ownerId: guild.ownerId?.toString() ?? null,
    systemChannelId: guild.systemChannelId?.toString() ?? null,
    welcomeMessages: guild.welcomeMessages,
    memberCount: guild.memberCount,
    tier: guild.tier,
    tierExpiresAt: guild.tierExpiresAt?.toISOString() ?? null,
    overture: overtureOf(guild),
    // Raid protection (docs/02): the same for everyone, like the rest.
    ...securityOf(guild),
  };
}

/**
 * Creates a server with the minimum for it to be of any use: its `@everyone` role, its
 * channels (the template's; without one, a `#general`) and its owner inside. The channel
 * names, in the creator's language (without it, in English).
 *
 * All in one transaction. A half-created server —without `@everyone`, for instance— is a
 * server in which nobody can do anything and that nobody can fix.
 */
export async function createGuild(
  ownerId: bigint,
  name: string,
  template: ServerTemplate = 'scratch',
  locale?: Language,
) {
  const guildId = generate();
  const everyoneId = generate();
  const channels = templateChannels(guildId, template, locale);
  // The first text one is the welcome one and where you land when creating it.
  const landing = channels.find((channel) => channel.type === 'text');
  if (!landing) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  await insertGuild({
    guildId,
    everyoneId,
    ownerId,
    name,
    everyonePermissions: DEFAULT_EVERYONE_PERMISSIONS,
    channels,
    systemChannelId: landing.id,
  });

  return { guildId, channelId: landing.id, everyoneId };
}

type ChannelRow = typeof schema.channels.$inferInsert & { id: bigint };

/** Everything for a new server, already with its ids, to write it in one go. */
interface NewGuild {
  readonly guildId: bigint;
  readonly everyoneId: bigint;
  readonly ownerId: bigint;
  readonly name: string;
  readonly everyonePermissions: bigint;
  readonly channels: readonly ChannelRow[];
  readonly systemChannelId: bigint | null;
  readonly defaultMessageNotifications?: 'all' | 'mentions';
  /** The other roles (this function adds the `@everyone`). */
  readonly roles?: readonly (typeof schema.roles.$inferInsert)[];
  readonly overwrites?: readonly (typeof schema.channelOverwrites.$inferInsert)[];
  /** The first line of its audit log, if it's born from something worth telling (imported). */
  readonly audit?: {
    readonly action: AuditAction;
    readonly changes: Record<string, { before: unknown; after: unknown }>;
  };
}

/**
 * Writes a whole new server in **one** transaction: the server, its `@everyone`, its owner
 * inside, the roles, the channels, the overwrites and, if there is one, its audit log
 * line. Creating a server (with a starter template) and importing it from Discord use it.
 *
 * `memberCount` isn't touched here nor anywhere else: the `guild_members` trigger keeps it
 * (migration 0003). Also adding it by hand counted it twice.
 */
async function insertGuild(guild: NewGuild): Promise<void> {
  const { guildId } = guild;
  await db.transaction(async (tx) => {
    await tx.insert(schema.guilds).values({
      id: guildId,
      type: 'server',
      name: guild.name,
      ownerId: guild.ownerId,
      defaultMessageNotifications: guild.defaultMessageNotifications ?? 'all',
      // New servers welcome people; those from before 0041, don't (docs/02).
      welcomeMessages: true,
      // And they're born with the raid alert on; those from before 0056, not (docs/02,
      // raid protection). It doesn't trip in their first 24 hours.
      raidAlerts: true,
    });

    await tx.insert(schema.roles).values([
      {
        id: guild.everyoneId,
        guildId,
        name: '@everyone',
        permissions: guild.everyonePermissions,
        position: 0,
        isEveryone: true,
      },
      ...(guild.roles ?? []),
    ]);

    await tx.insert(schema.guildMembers).values({ guildId, userId: guild.ownerId });
    // In batches: an imported server can bring hundreds of channels and overwrites, and
    // Postgres doesn't accept more than 65,535 parameters in a statement.
    for (let i = 0; i < guild.channels.length; i += 500) {
      await tx.insert(schema.channels).values(guild.channels.slice(i, i + 500));
    }
    const overwrites = guild.overwrites ?? [];
    for (let i = 0; i < overwrites.length; i += 1000) {
      await tx.insert(schema.channelOverwrites).values(overwrites.slice(i, i + 1000));
    }

    if (guild.systemChannelId !== null) {
      await tx
        .update(schema.guilds)
        .set({ systemChannelId: guild.systemChannelId })
        .where(eq(schema.guilds.id, guildId));
    }

    if (guild.audit) {
      await tx.insert(schema.auditLogs).values({
        id: generate(),
        guildId,
        actorId: guild.ownerId,
        action: guild.audit.action,
        targetId: guildId,
        changes: guild.audit.changes,
      });
    }
  });
}

/**
 * Creates a server with the structure of an already translated Discord template
 * (`convertDiscordTemplate`, which has trimmed it to the plan's caps). The template's
 * keys are swapped here for new snowflakes: parents, overwrites and the welcome channel
 * are linked by them. Whoever imports ends up as owner.
 */
export async function importDiscordServer(
  ownerId: bigint,
  name: string,
  plan: ImportPlan,
): Promise<{ guildId: bigint; channelId: bigint | null }> {
  const guildId = generate();
  const everyoneId = generate();

  const roleIdOf = new Map<string, bigint>([[plan.everyone.key, everyoneId]]);
  for (const role of plan.roles) roleIdOf.set(role.key, generate());
  const channelIdOf = new Map(plan.channels.map((channel) => [channel.key, generate()]));
  const id = (map: ReadonlyMap<string, bigint>, key: string): bigint => {
    const value = map.get(key);
    if (value === undefined) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    return value;
  };

  const channels: ChannelRow[] = plan.channels.map((channel) => ({
    id: id(channelIdOf, channel.key),
    guildId,
    type: channel.type,
    name: channel.name,
    topic: channel.topic,
    position: channel.position,
    parentId: channel.parentKey === null ? null : id(channelIdOf, channel.parentKey),
    rateLimitPerUser: channel.slowmode,
    nsfw: channel.nsfw,
    userLimit: channel.userLimit,
  }));
  const channelId =
    plan.welcomeChannelKey === null ? null : id(channelIdOf, plan.welcomeChannelKey);

  await insertGuild({
    guildId,
    everyoneId,
    ownerId,
    name,
    everyonePermissions: plan.everyone.permissions,
    defaultMessageNotifications: plan.notifications,
    // Discord's level isn't applied (docs/02, raid protection): on moving day
    // everyone arrives with a new account or as a guest, and couldn't write. The preview
    // says which one it had, to raise it by hand in Settings › Safety.
    roles: plan.roles.map((role) => ({
      id: id(roleIdOf, role.key),
      guildId,
      name: role.name,
      color: role.color,
      permissions: role.permissions,
      position: role.position,
      hoist: role.hoist,
      mentionable: role.mentionable,
    })),
    channels,
    overwrites: plan.channels.flatMap((channel) =>
      channel.overwrites.map((ow) => ({
        channelId: id(channelIdOf, channel.key),
        targetId: id(roleIdOf, ow.target),
        targetType: 'role' as const,
        allow: ow.allow,
        deny: ow.deny,
      })),
    ),
    systemChannelId: channelId,
    audit: {
      action: 'guild_import',
      changes: {
        origin: {
          before: null,
          after: {
            source: 'discord',
            template: plan.code,
            channels: plan.channels.length,
            roles: plan.roles.length,
          },
        },
      },
    },
  });

  return { guildId, channelId };
}

/**
 * A template's channel rows, in order. At the top level, categories and loose channels
 * share ordering; inside a category, its channels are numbered from 0 (docs/02,
 * `channels.position`).
 */
export function templateChannels(
  guildId: bigint,
  template: ServerTemplate,
  locale?: Language,
): ChannelRow[] {
  const rows: ChannelRow[] = [];
  let topLevel = 0;

  for (const block of templateBlocks(template, locale)) {
    let parentId: bigint | null = null;
    if (block.category !== null) {
      parentId = generate();
      rows.push({
        id: parentId,
        guildId,
        type: 'category',
        name: block.category,
        position: topLevel++,
      });
    }
    block.channels.forEach((channel, index) => {
      rows.push({
        id: generate(),
        guildId,
        type: channel.type,
        name: channel.name,
        position: parentId === null ? topLevel++ : index,
        parentId,
      });
    });
  }

  return rows;
}

/**
 * That someone fits in one more server (docs/06: 100, on any plan). It's checked when
 * creating and when joining with an invite; DMs and groups don't count.
 */
export async function assertRoomForAnotherServer(userId: bigint): Promise<void> {
  const [tally] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.userId, userId), eq(schema.guilds.type, 'server')));

  if ((tally?.total ?? 0) >= MAX_SERVERS_PER_USER) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      limit: 'servers',
      max: MAX_SERVERS_PER_USER,
    });
  }
}

/**
 * Creates a server channel, with the plan's channel cap. `executor` is the connection or
 * the transaction it goes in: opening a ticket creates it inside its own, with the
 * server's row locked (docs/02, tickets).
 *
 * A channel made by hand is born last (`position = total`). With `arriba`, it's born first
 * within its parent (`position = 0`, in its category or at the top level) and the rest of
 * that parent move down one: that's how a ticket comes in, the newest on top. So two at
 * once don't tie, the caller must have the server's row locked, like when creating a role.
 */
export async function createChannel(
  guildId: bigint,
  input: CreateChannelInput,
  executor: Pick<typeof db, 'select' | 'insert' | 'update'> = db,
  options: { readonly atTop?: boolean } = {},
): Promise<typeof schema.channels.$inferSelect> {
  const [tally] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.channels)
    // Threads don't count towards the plan's channels (docs/02, threads); the condition is also
    // the partial `channels_guild_id_idx`'s.
    .where(and(eq(schema.channels.guildId, guildId), ne(schema.channels.type, 'thread')));

  // From the server's plan. If it dropped a tier with more channels than allowed, nothing
  // is deleted: it just can't create more until it's back below (docs/06).
  const total = tally?.total ?? 0;
  const { maxChannels } = await entitlementsInGuild(guildId, null);
  if (total >= maxChannels) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 400, {
      channels: `This server’s plan allows ${String(maxChannels)} channels.`,
      maxChannels,
    });
  }

  // A category doesn't live inside another: it would be a tree, and everybody's UI
  // assumes two levels.
  if (input.parentId != null && input.type === 'category') {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      parentId: 'A category can’t be inside another one.',
    });
  }

  // The category has to be from this server and really be a category: otherwise, a
  // channel could hang from something in someone else's server.
  if (input.parentId != null) {
    const [parent] = await executor
      .select({ type: schema.channels.type })
      .from(schema.channels)
      .where(
        and(eq(schema.channels.id, BigInt(input.parentId)), eq(schema.channels.guildId, guildId)),
      )
      .limit(1);

    if (parent?.type !== 'category') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }

  const parentId = input.parentId == null ? null : BigInt(input.parentId);
  if (options.atTop === true) {
    // Those of that same parent move down one and keep their order (by `channels_guild_id_idx`).
    await executor
      .update(schema.channels)
      .set({ position: sql`${schema.channels.position} + 1` })
      .where(
        and(
          eq(schema.channels.guildId, guildId),
          ne(schema.channels.type, 'thread'),
          parentId === null
            ? isNull(schema.channels.parentId)
            : eq(schema.channels.parentId, parentId),
        ),
      );
  }

  const [channel] = await executor
    .insert(schema.channels)
    .values({
      id: generate(),
      guildId,
      type: input.type,
      name: normalizeChannelName(input.name, input.type),
      topic: input.topic ?? null,
      parentId,
      position: options.atTop === true ? 0 : total,
    })
    .returning();

  if (!channel) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return channel;
}

/**
 * Reorders channels or roles in a single call.
 *
 * The whole list and not one by one: reordering in parts leaves intermediate states with
 * two things in the same position, and whoever is watching sees the list dance.
 */
export async function reorderChannels(
  guildId: bigint,
  items: readonly { id: string; position: number; parentId?: string | null | undefined }[],
): Promise<void> {
  // The parent has to be a category of this server, and a category doesn't hang from
  // anything. Without this a channel could hang from a text channel, or from a category
  // in someone else's server.
  const channels = await db
    .select({ id: schema.channels.id, type: schema.channels.type })
    .from(schema.channels)
    // Without threads: they aren't placed in the list, so one here is "unknown".
    .where(and(eq(schema.channels.guildId, guildId), ne(schema.channels.type, 'thread')))
    .limit(MAX_CHANNELS_PER_GUILD);
  const typeOf = new Map(channels.map((c) => [c.id.toString(), c.type]));

  for (const item of items) {
    const type = typeOf.get(item.id);
    if (type === undefined) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    if (item.parentId == null) continue;
    if (type === 'category' || typeOf.get(item.parentId) !== 'category') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        parentId: 'A channel can only go inside a category of this server.',
      });
    }
  }

  await db.transaction(async (tx) => {
    for (const item of items) {
      await tx
        .update(schema.channels)
        .set({
          position: item.position,
          ...(item.parentId === undefined
            ? {}
            : { parentId: item.parentId === null ? null : BigInt(item.parentId) }),
        })
        .where(
          and(
            eq(schema.channels.id, BigInt(item.id)),
            eq(schema.channels.guildId, guildId),
            ne(schema.channels.type, 'thread'),
          ),
        );
    }
  });
}

/**
 * Nobody grants what they don't have.
 *
 * Without this check, whoever has MANAGE_ROLES and nothing else can create a role with
 * ADMINISTRATOR, give it to themselves and take over the server. It's the classic
 * privilege escalation of this kind of app, and the hierarchy doesn't cover it: the new
 * role would be below theirs and would pass every other check.
 */
export function assertNoEscalation(actorPermissions: bigint, requestedPermissions: bigint): void {
  if (has(actorPermissions, Permission.ADMINISTRATOR)) return;

  const extra = requestedPermissions & ~actorPermissions;
  if (extra !== 0n) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
      permissions: 'You can’t grant permissions you don’t have.',
    });
  }
}

/**
 * A new role is born **at the bottom**, right above @everyone (position 1), and the rest
 * move up one, like in Discord (docs/02, roles). That way whoever creates it, the owner
 * or someone with MANAGE_ROLES, always stays above and can edit and move it; and positions
 * don't repeat. Until October 2026 it was born at the very top (`position = total`): a
 * moderator created a role they could no longer touch, and after deleting one, the new one
 * tied with another and reordering them did nothing. The server's row is locked: two
 * creations at once don't step on each other's positions.
 */
export async function createRole(
  guildId: bigint,
  input: CreateRoleInput,
  extra: { readonly compatPermissions?: bigint | null } = {},
) {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .for('update');

    const [tally] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, guildId));
    if ((tally?.total ?? 0) >= MAX_ROLES_PER_GUILD) {
      throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 400, {
        roles: `A server can’t have more than ${String(MAX_ROLES_PER_GUILD)} roles.`,
      });
    }

    await tx
      .update(schema.roles)
      .set({ position: sql`${schema.roles.position} + 1` })
      .where(and(eq(schema.roles.guildId, guildId), eq(schema.roles.isEveryone, false)));

    const [role] = await tx
      .insert(schema.roles)
      .values({
        id: generate(),
        guildId,
        name: input.name,
        color: input.color ?? 0,
        permissions: input.permissions ?? 0n,
        // Discord's bits without a pair, only when a bot writes them (docs/12, 9.3).
        compatPermissions: extra.compatPermissions ?? null,
        position: 1,
        hoist: input.hoist ?? false,
        mentionable: input.mentionable ?? false,
      })
      .returning();

    if (!role) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    return role;
  });
}

export async function roleOf(guildId: bigint, roleId: bigint) {
  const [role] = await db
    .select()
    .from(schema.roles)
    .where(and(eq(schema.roles.id, roleId), eq(schema.roles.guildId, guildId)))
    .limit(1);

  if (!role) throw new ApiError(ErrorCode.UNKNOWN_ROLE, 404);
  return role;
}

export async function rolesOf(guildId: bigint) {
  return db
    .select()
    .from(schema.roles)
    .where(eq(schema.roles.guildId, guildId))
    .orderBy(desc(schema.roles.position))
    .limit(MAX_ROLES_PER_GUILD);
}

/** A short code, readable when dictated and checking it doesn't exist yet. */
export async function generateInviteCode(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    // `join` and not `+=`: indexing a string returns `string | undefined` with
    // `noUncheckedIndexedAccess`, and concatenating that would end up putting a literal
    // "undefined" into an invite code.
    const code = Array.from({ length: INVITE_LENGTH }, () =>
      INVITE_ALPHABET.charAt(randomInt(INVITE_ALPHABET.length)),
    ).join('');

    const [exists] = await db
      .select({ code: schema.invites.code })
      .from(schema.invites)
      .where(eq(schema.invites.code, code))
      .limit(1);

    if (!exists) return code;
  }

  throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
}

export async function createInvite(
  guildId: bigint,
  channelId: bigint,
  inviterId: bigint,
  input: CreateInviteInput,
) {
  const maxAge = input.maxAgeSeconds ?? 7 * 24 * 3600;

  const [invite] = await db
    .insert(schema.invites)
    .values({
      code: await generateInviteCode(),
      guildId,
      channelId,
      inviterId,
      maxUses: input.maxUses ?? 0,
      maxAgeSeconds: maxAge,
      expiresAt: maxAge === 0 ? null : new Date(Date.now() + maxAge * 1000),
    })
    .returning();

  if (!invite) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return invite;
}

/** Undoes the transaction of an invite whose user turned out to be in already. */
const ALREADY_IN = new Error('already a member');

/**
 * Uses an invite and lets in whoever brings it.
 *
 * The checks go in this order on purpose: first whether the invite is valid, then
 * whether that user can join. The other way round, a banned user would know whether the
 * code is good.
 */
export async function redeemInvite(code: string, userId: bigint) {
  const invite = await resolveInvite(code);
  if (!invite || !isInviteLive(invite)) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);

  // You only join a server this way, and never one suspended by the staff: invites to a
  // group that might exist from before don't serve to sneak into it.
  const [target] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, invite.guildId))
    .limit(1);
  if (target?.type !== 'server' || (await isGuildSuspended(invite.guildId))) {
    throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
  }

  if (await isBanned(invite.guildId, userId)) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);

  const [alreadyIn] = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(
      and(eq(schema.guildMembers.guildId, invite.guildId), eq(schema.guildMembers.userId, userId)),
    )
    .limit(1);

  // Using an invite again while inside isn't an error nor spends a use: where it leads is
  // returned and that's it.
  if (alreadyIn) return { invite, joined: false };
  // The pause and the account age (docs/02, raid protection).
  await assertCanJoin(invite.guildId, userId);
  await assertRoomForAnotherServer(userId);

  // The use is spent first, with every condition in the `WHERE` (like a beta code): it was
  // `uses = <what was read> + 1`, and N requests at once let N accounts in through a
  // single-use invite (docs/09, the 0.0.22 review). The row stays locked until the end, and
  // if nothing was spent, nobody joins.
  const joined = await db
    .transaction(async (tx) => {
      if (invite.isCustom) {
        await incrementCustomInviteUses(tx, invite.guildId);
      } else {
        const spent = await tx
          .update(schema.invites)
          .set({ uses: sql`${schema.invites.uses} + 1` })
          .where(
            and(
              eq(schema.invites.code, invite.code),
              or(eq(schema.invites.maxUses, 0), lt(schema.invites.uses, schema.invites.maxUses)),
              or(isNull(schema.invites.expiresAt), gt(schema.invites.expiresAt, new Date())),
            ),
          )
          .returning({ code: schema.invites.code });
        if (spent.length === 0) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
      }
      // The same person twice at once: the second finds them already in and spends nothing
      // (the transaction is undone).
      const inserted = await tx
        .insert(schema.guildMembers)
        .values({ guildId: invite.guildId, userId })
        .onConflictDoNothing()
        .returning({ userId: schema.guildMembers.userId });
      if (inserted.length === 0) throw ALREADY_IN;
      return true;
    })
    .catch((error: unknown) => {
      if (error === ALREADY_IN) return false;
      throw error;
    });

  return { invite, joined };
}

/** What a member's row holds in storage: their per-server images (P3). */
const MEMBER_IMAGES = {
  avatarUrl: schema.guildMembers.avatarUrl,
  bannerUrl: schema.guildMembers.bannerUrl,
};

/**
 * Removes someone from the server. Their messages stay: they belong to the conversation.
 *
 * It's the path of every exit (leaving, being kicked, an account's purge, a revoked
 * Overture pass; the ban, `banMember`, does the same): that's why here, in the same
 * transaction, their open tickets are closed, and right afterwards they're announced
 * (tickets/on-leave.ts, docs/02, tickets).
 */
export async function kickMember(guildId: bigint, userId: bigint): Promise<void> {
  const { closed, images } = await db.transaction(async (tx) => {
    // First the member's row (and with it, through the counter, the server's), like when
    // reopening a ticket: the same lock order, so they don't wait on each other.
    const [removed] = await tx
      .delete(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
      .returning(MEMBER_IMAGES);
    return { closed: await closeLeaverTickets(tx, guildId, userId), images: removed };
  });
  await announceClosedTickets(closed);
  // Their per-server avatar and banner go with the row (docs/02, P3).
  if (images) await deleteMemberImages(guildId, userId, images);
}

/** Bans: records it in `bans` and removes them from the server, with their tickets as in `kickMember`. */
export async function banMember(input: {
  guildId: bigint;
  userId: bigint;
  moderatorId: bigint;
  reason: string | null;
  expiresAt: Date | null;
}): Promise<void> {
  const { closed, images } = await db.transaction(async (tx) => {
    // First remove them (the member's row before anything else, as in `kickMember`).
    const [removed] = await tx
      .delete(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, input.guildId),
          eq(schema.guildMembers.userId, input.userId),
        ),
      )
      .returning(MEMBER_IMAGES);

    await tx
      .insert(schema.bans)
      .values({
        guildId: input.guildId,
        userId: input.userId,
        moderatorId: input.moderatorId,
        reason: input.reason,
        expiresAt: input.expiresAt,
      })
      .onConflictDoUpdate({
        target: [schema.bans.guildId, schema.bans.userId],
        set: { reason: input.reason, expiresAt: input.expiresAt },
      });

    return { closed: await closeLeaverTickets(tx, input.guildId, input.userId), images: removed };
  });
  await announceClosedTickets(closed);
  // As when leaving: their per-server images go (P3).
  if (images) await deleteMemberImages(input.guildId, input.userId, images);
}

/**
 * A page of a server's audit log, newest first, by `audit_logs_guild_id_idx (guild_id, id)`:
 * before an id, or (0.0.26, the bots' `after`) the next ones after it. Optionally only one
 * actor's or some actions (the bots' `user_id` and `action_type`): those two aren't indexed,
 * so the scan walks the server's rows by id until the page fills.
 */
export async function listAuditLogs(
  guildId: bigint,
  options: {
    before?: bigint | undefined;
    after?: bigint | undefined;
    limit?: number | undefined;
    actorId?: bigint | undefined;
    actions?: readonly AuditAction[] | undefined;
    /**
     * Of `overwrite_update`, only setting one or only removing one (a bot's `action_type` 14 and
     * 15: one Klang action, two of Discord's). A removal is the row without an overwrite after.
     */
    overwrite?: 'set' | 'removed' | undefined;
  },
) {
  // A JSON path in the condition: drizzle has no operator for it, so a `sql` fragment (the
  // column is drizzle's, nothing of the request goes in it).
  const after = sql`(${schema.auditLogs.changes} -> 'overwrite' ->> 'after')`;
  const forward = options.after !== undefined && options.before === undefined;
  const rows = await db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.guildId, guildId),
        options.before === undefined ? undefined : lt(schema.auditLogs.id, options.before),
        options.after === undefined ? undefined : gt(schema.auditLogs.id, options.after),
        options.actorId === undefined ? undefined : eq(schema.auditLogs.actorId, options.actorId),
        options.actions === undefined
          ? undefined
          : inArray(schema.auditLogs.action, [...options.actions]),
        options.overwrite === undefined
          ? undefined
          : options.overwrite === 'removed'
            ? sql`${after} is null`
            : sql`${after} is not null`,
      ),
    )
    .orderBy(forward ? asc(schema.auditLogs.id) : desc(schema.auditLogs.id))
    .limit(options.limit ?? 50);
  return forward ? rows.reverse() : rows;
}

/** The permissions someone can hand out, so the client can render the UI. */
export function grantablePermissions(permissions: bigint): bigint {
  return has(permissions, Permission.ADMINISTRATOR) ? ALL_PERMISSIONS : permissions;
}

/**
 * Someone's member record inside a server, as it travels in `GUILD_MEMBER_ADD` and
 * `GUILD_MEMBER_UPDATE`: who they are, which roles they have, their nickname, since when
 * they're in and until when they're timed out (docs/04, timeouts).
 */
export async function memberOf(guildId: bigint, userId: bigint): Promise<GuildMember | null> {
  const [row] = await db
    .select({ member: schema.guildMembers, user: schema.users })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (!row) return null;

  const roles = await db
    .select({ roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)))
    .limit(MAX_ROLES_PER_GUILD);

  return {
    guildId: guildId.toString(),
    user: toPublicUser(row.user),
    roleIds: roles.map((role) => role.roleId.toString()),
    nickname: row.member.nickname,
    joinedAt: row.member.joinedAt.toISOString(),
    communicationDisabledUntil: row.member.communicationDisabledUntil?.toISOString() ?? null,
    // Their profile in this server (P3), always: a `GUILD_MEMBER_UPDATE` with null is how
    // everyone learns they went back to the global one.
    avatarUrl: row.member.avatarUrl,
    bannerUrl: row.member.bannerUrl,
    bio: row.member.bio,
  };
}

/** Changing a server channel's name, topic or category. */
export async function updateServerChannel(
  channel: typeof schema.channels.$inferSelect,
  input: UpdateChannelInput,
): Promise<void> {
  // A thread is changed by its own route (threads.ts): its parent isn't a category.
  if (channel.type === 'thread') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  if (input.parentId != null) {
    if (channel.type === 'category') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        parentId: 'A category can’t be inside another one.',
      });
    }

    // The category has to be from the same server and really be a category: otherwise,
    // a channel could hang from someone else's server.
    const [parent] = await db
      .select({ type: schema.channels.type })
      .from(schema.channels)
      .where(
        and(
          eq(schema.channels.id, BigInt(input.parentId)),
          eq(schema.channels.guildId, channel.guildId),
        ),
      )
      .limit(1);

    if (parent?.type !== 'category') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }

  await db
    .update(schema.channels)
    .set({
      ...(input.name === undefined ? {} : { name: normalizeChannelName(input.name, channel.type) }),
      ...(input.topic === undefined ? {} : { topic: input.topic }),
      ...(input.parentId === undefined
        ? {}
        : { parentId: input.parentId === null ? null : BigInt(input.parentId) }),
      ...(input.rateLimitPerUser === undefined ? {} : { rateLimitPerUser: input.rateLimitPerUser }),
      ...(input.nsfw === undefined ? {} : { nsfw: input.nsfw }),
      // The user limit only makes sense in a voice channel.
      ...(input.userLimit === undefined || channel.type !== 'voice'
        ? {}
        : { userLimit: input.userLimit === 0 ? null : input.userLimit }),
    })
    .where(eq(schema.channels.id, channel.id));
}

/**
 * Reorders the roles.
 *
 * Nobody places a role at their height or above: if they could, anyone with MANAGE_ROLES
 * would raise theirs to the top and rule over everyone. The owner can, being above the
 * hierarchy.
 */
export async function reorderRoles(
  guildId: bigint,
  actor: { member: MemberContext; guild: GuildContext },
  items: readonly { id: string; position: number }[],
): Promise<void> {
  const roles = await rolesOf(guildId);
  const byId = new Map(roles.map((role) => [role.id.toString(), role]));
  const isOwner = actor.guild.ownerId === actor.member.userId;
  const ceiling = highestPosition(actor.member, actor.guild);

  for (const item of items) {
    const role = byId.get(item.id);
    if (!role) throw new ApiError(ErrorCode.UNKNOWN_ROLE, 404);
    if (role.isEveryone) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        role: 'The @everyone role is always at the bottom.',
      });
    }

    const asRole = { id: item.id, permissions: role.permissions, position: role.position };
    if (!canManageRole(actor.member, actor.guild, asRole)) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    }
    if (!isOwner && item.position >= ceiling) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
        position: 'You can’t place a role at or above your own.',
      });
    }
  }

  await db.transaction(async (tx) => {
    for (const item of items) {
      await tx
        .update(schema.roles)
        .set({ position: item.position })
        .where(and(eq(schema.roles.id, BigInt(item.id)), eq(schema.roles.guildId, guildId)));
    }
  });
}

export function toInvite(row: typeof schema.invites.$inferSelect): Invite {
  return {
    code: row.code,
    guildId: row.guildId.toString(),
    channelId: row.channelId.toString(),
    inviterId: row.inviterId?.toString() ?? null,
    maxUses: row.maxUses,
    uses: row.uses,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** A server's live invites, newest first. */
export async function invitesOf(guildId: bigint): Promise<Invite[]> {
  const rows = await db
    .select()
    .from(schema.invites)
    .where(eq(schema.invites.guildId, guildId))
    .orderBy(desc(schema.invites.createdAt))
    .limit(500);

  const now = Date.now();
  return rows
    .filter(
      (row) =>
        (row.expiresAt === null || row.expiresAt.getTime() > now) &&
        (row.maxUses === 0 || row.uses < row.maxUses),
    )
    .map(toInvite);
}

/** A regular invite, by its exact code (not the custom invite link). */
export async function inviteByCode(code: string) {
  const [invite] = await db
    .select()
    .from(schema.invites)
    .where(eq(schema.invites.code, code))
    .limit(1);
  return invite ?? null;
}

/**
 * What's needed from an invite to use it, whether it comes from `invites` or is a
 * server's custom invite link (docs/06). The custom one doesn't expire, has no cap,
 * doesn't speak on anyone's behalf (`inviterId` as `null`) and leads to the welcome
 * channel, if there is one: it's where you land when opening the server.
 */
export interface ResolvedInvite {
  readonly code: string;
  readonly guildId: bigint;
  readonly channelId: bigint | null;
  readonly inviterId: bigint | null;
  readonly maxUses: number;
  readonly uses: number;
  readonly expiresAt: Date | null;
  readonly isCustom: boolean;
}

/**
 * What a code leads to: first an invite with that exact code and, if there's none, the
 * custom invite link that has it (case-insensitive, and only if the server has Tier 2 in
 * force). They can't clash: a link can't have the shape of a generated code nor match an
 * invite that already exists (`setCustomInvite`).
 */
export async function resolveInvite(code: string): Promise<ResolvedInvite | null> {
  const invite = await inviteByCode(code);
  if (invite) return { ...invite, isCustom: false };

  const guild = await customInviteGuild(code);
  if (!guild) return null;
  return {
    code: guild.code,
    guildId: guild.id,
    channelId: guild.systemChannelId,
    inviterId: null,
    maxUses: 0,
    uses: guild.uses,
    expiresAt: null,
    isCustom: true,
  };
}

/** Neither expired nor used up. */
export function isInviteLive(invite: Pick<ResolvedInvite, 'expiresAt' | 'maxUses' | 'uses'>) {
  return (
    (invite.expiresAt === null || invite.expiresAt.getTime() > Date.now()) &&
    (invite.maxUses === 0 || invite.uses < invite.maxUses)
  );
}

/**
 * What's shown of an invite before accepting it: where it leads.
 *
 * Just enough to decide —name, icon, banner and how many people there are—, never the
 * channels or the members: whoever has the code isn't inside yet. It's what an invite's
 * card in a message and the `/invite/:code` screen render.
 */
export async function previewInvite(code: string): Promise<InvitePreview> {
  const invite = await resolveInvite(code);
  if (!invite || !isInviteLive(invite)) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);

  const [guild] = await db
    .select()
    .from(schema.guilds)
    .where(eq(schema.guilds.id, invite.guildId))
    .limit(1);
  if (guild?.type !== 'server' || (await isGuildSuspended(guild.id))) {
    throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
  }

  // The inviter, with their name and avatar in that server, as long as they're still
  // inside: if they left or were kicked, the invite is still valid but no longer speaks on
  // their behalf.
  const [inviter] =
    invite.inviterId === null
      ? []
      : await db
          .select({
            nickname: schema.guildMembers.nickname,
            guildAvatarUrl: schema.guildMembers.avatarUrl,
            displayName: schema.users.displayName,
            avatarUrl: schema.users.avatarUrl,
          })
          .from(schema.guildMembers)
          .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
          .where(
            and(
              eq(schema.guildMembers.guildId, guild.id),
              eq(schema.guildMembers.userId, invite.inviterId),
            ),
          )
          .limit(1);

  return {
    code: invite.code,
    guild: {
      id: guild.id.toString(),
      name: guild.name ?? '',
      iconUrl: guild.iconUrl,
      // If the server dropped a tier, the banner stays stored but isn't shown (docs/06),
      // not to someone who isn't inside yet either.
      bannerUrl: getEntitlements(guild).guildBanner ? guild.bannerUrl : null,
      memberCount: guild.memberCount,
      onlineCount: await onlineCountIn(guild.id),
    },
    inviter:
      inviter === undefined
        ? null
        : {
            displayName: inviter.nickname ?? inviter.displayName,
            avatarUrl: inviter.guildAvatarUrl ?? inviter.avatarUrl,
          },
    expiresAt: invite.expiresAt?.toISOString() ?? null,
    // What the newcomer has to know before pressing (docs/02, raid protection): whether joins are
    // paused and what account age it requires.
    joinsPaused: (() => {
      const pause = securityOf(guild).joinsPause;
      return pause === null ? null : { until: pause.until };
    })(),
    minAccountAgeSeconds: guild.minAccountAgeSeconds,
    // The custom invite link belongs to the server, not to a voice channel.
    voiceChannel:
      invite.channelId === null || invite.isCustom
        ? null
        : await inviteVoiceChannel(guild.id, invite.channelId),
  };
}

/**
 * The voice channel an invite leads to, if it's a voice one (docs/05, voice channel invites). Of
 * one `@everyone` can't see (private), only the id: neither the name nor who's inside, which
 * whoever has the code has no reason to know yet. Who's inside comes from the voice state in Valkey
 * (one read of the server's hash), without ids.
 */
async function inviteVoiceChannel(
  guildId: bigint,
  channelId: bigint,
): Promise<InvitePreview['voiceChannel']> {
  const [channel] = await db
    .select({ id: schema.channels.id, name: schema.channels.name, type: schema.channels.type })
    .from(schema.channels)
    .where(and(eq(schema.channels.id, channelId), eq(schema.channels.guildId, guildId)))
    .limit(1);
  if (channel?.type !== 'voice') return null;

  const id = channel.id.toString();
  const everyonePermissions = await everyonePermissionsIn(db, { guildId, channelId });
  if (!has(everyonePermissions, Permission.VIEW_CHANNEL)) return { id, name: null, inside: null };

  const inside = (await guildVoiceStates(guildId))
    .filter((state) => state.channelId === id)
    // By name, like the voice list they'll see when joining.
    .sort((a, b) => a.user.displayName.localeCompare(b.user.displayName));
  return {
    id,
    name: channel.name,
    inside: {
      count: inside.length,
      people: inside.slice(0, MAX_VOICE_PEOPLE_IN_INVITE).map((state) => ({
        displayName: state.user.displayName,
        avatarUrl: state.user.avatarUrl,
      })),
    },
  };
}

/**
 * Deletes a whole server. The tables hanging from it go in cascade.
 *
 * Messages don't: the table is partitioned and has no foreign key to channels, so they're
 * left orphaned. Nobody can read them —the channel no longer exists and the API answers
 * 404—, and a scheduled job will clean them up. Their attachments don't wait for it: their
 * rows and files go in the background (docs/09, deleted files), because their URLs are
 * public.
 */
/** More than any server can have (docs/06, channels per tier): the cap of that query. */
const MAX_CHANNELS_TO_DISPOSE = 2000;

export async function deleteGuild(guildId: bigint): Promise<void> {
  // What's paid for it, before anything else: if Stripe fails, it isn't deleted (docs/06).
  const withIncludedTier = await endGuildPaidTiers(guildId);
  // The images of its emojis and stickers, before their rows go with it in cascade.
  await Promise.all([deleteEmojiImages(guildId), deleteStickerImages(guildId)]);
  // Its channels, before they go in cascade: their messages' attachments are looked up by them.
  // And its threads' (docs/02, threads), by `channels_threads_idx` from those channels.
  const channels = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(and(eq(schema.channels.guildId, guildId), ne(schema.channels.type, 'thread')))
    .limit(MAX_CHANNELS_TO_DISPOSE);
  const threads = await threadIdsOf(channels.map((channel) => channel.id));
  await db.delete(schema.guilds).where(eq(schema.guilds.id, guildId));
  disposeChannelAttachmentsInBackground([...channels.map((channel) => channel.id), ...threads]);
  // Its members' own avatars and banners (P3): their rows went in cascade, the files go by prefix.
  await deleteAllMemberImages(guildId);
  for (const userId of withIncludedTier) await announceSubscription(userId);
  // Its stats don't hang from it by foreign key (docs/02, stats): by hand, by the
  // primary key, which starts with the server. Whatever was left in Valkey may get into
  // the next flush: a few rows without a server that nobody reads and that the expiry
  // sweep takes away.
  await db.delete(schema.statsDaily).where(eq(schema.statsDaily.guildId, guildId));
  await db.delete(schema.statsHourly).where(eq(schema.statsHourly.guildId, guildId));
}

/**
 * Deletes a channel. If it's a category, what's inside is left loose instead of hanging
 * from something that no longer exists.
 *
 * And it keeps the permissions it inherited (docs/04, category inheritance): without
 * this, deleting a closed category would leave the channels inside visible to everyone.
 * Each one receives the category's overwrites merged with its own (`flattenInheritance`),
 * which never grant more than what one had.
 */
export async function deleteChannel(channel: typeof schema.channels.$inferSelect): Promise<void> {
  // A text or voice channel takes its threads with it (docs/02, threads): a thread without its
  // channel has no permissions to take from. Their ids first: their messages' attachments are
  // looked up by them.
  const threads = channel.type === 'category' ? [] : await threadIdsOf([channel.id]);
  await db.transaction(async (tx) => {
    if (threads.length > 0) {
      await tx.delete(schema.channels).where(inArray(schema.channels.id, threads));
    }
    if (channel.type === 'category') {
      await inheritOnRelease(tx, channel);
      await tx
        .update(schema.channels)
        .set({ parentId: null })
        .where(
          and(
            eq(schema.channels.guildId, channel.guildId),
            eq(schema.channels.parentId, channel.id),
          ),
        );
    }
    await tx.delete(schema.channels).where(eq(schema.channels.id, channel.id));
  });
  // Its messages' attachments (a deleted ticket's, for instance): in the background, like a
  // server's (docs/09, deleted files).
  disposeChannelAttachmentsInBackground([channel.id, ...threads]);
}

/** More threads than a channel will reasonably have: the cap of the disposal's query. */
const MAX_THREADS_TO_DISPOSE = 20_000;

/** The threads of these channels (any age), by `channels_threads_idx`. */
async function threadIdsOf(channelIds: readonly bigint[]): Promise<bigint[]> {
  if (channelIds.length === 0) return [];
  const rows = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(eq(schema.channels.type, 'thread'), inArray(schema.channels.parentId, [...channelIds])),
    )
    .limit(MAX_THREADS_TO_DISPOSE);
  return rows.map((row) => row.id);
}

/**
 * Moving a channel to another category changes its permissions: it stops inheriting
 * from one and starts inheriting from another (docs/04, category inheritance). It's
 * touching permissions, so it needs the same as touching its overwrites: `MANAGE_ROLES`
 * in the channel and in the target category. With `MANAGE_CHANNELS` alone, taking a
 * channel out of a closed category would show it to the whole server.
 *
 * `changes` are the channels with the category they go to; those that don't change
 * category require nothing else.
 */
export async function assertCanMoveChannels(
  guildId: bigint,
  userId: bigint,
  changes: readonly { id: string; parentId?: string | null | undefined }[],
): Promise<void> {
  const withParent = changes.filter((change) => change.parentId !== undefined);
  if (withParent.length === 0) return;

  const current = await db
    .select({
      id: schema.channels.id,
      type: schema.channels.type,
      parentId: schema.channels.parentId,
    })
    .from(schema.channels)
    .where(and(eq(schema.channels.guildId, guildId), ne(schema.channels.type, 'thread')))
    .limit(MAX_CHANNELS_PER_GUILD);
  const byId = new Map(current.map((c) => [c.id.toString(), c]));

  // What doesn't exist or isn't a category is rejected by the usual validation, with its
  // usual error; here only who can move what can be moved is checked.
  const toCheck = new Set<string>();
  for (const change of withParent) {
    const existing = byId.get(change.id);
    const next = change.parentId ?? null;
    if (!existing || (existing.parentId?.toString() ?? null) === next) continue;
    toCheck.add(change.id);
    if (next !== null && byId.get(next)?.type === 'category') toCheck.add(next);
  }

  for (const id of toCheck) {
    await requireChannelPermission(BigInt(id), userId, Permission.MANAGE_ROLES);
  }
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The channels of a category being deleted keep what they inherited. */
async function inheritOnRelease(
  tx: Transaction,
  category: typeof schema.channels.$inferSelect,
): Promise<void> {
  const children = await tx
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, category.guildId),
        ne(schema.channels.type, 'thread'),
        eq(schema.channels.parentId, category.id),
      ),
    )
    .limit(MAX_CHANNELS_PER_GUILD);
  if (children.length === 0) return;

  const ids = [category.id, ...children.map((child) => child.id)];
  const rows = await tx
    .select()
    .from(schema.channelOverwrites)
    .where(inArray(schema.channelOverwrites.channelId, ids))
    .limit(ids.length * MAX_ROLES_PER_GUILD);

  // A category without overwrites gave nothing to anyone: there's nothing to inherit.
  const ofCategory = rows.filter((row) => row.channelId === category.id);
  if (ofCategory.length === 0) return;

  // The type (role or member) goes with the target, not with the channel: any one's works.
  const typeOf = new Map(rows.map((row) => [row.targetId.toString(), row.targetType]));
  const toMap = (ofChannel: typeof rows) =>
    new Map(
      ofChannel.map((row) => [row.targetId.toString(), { allow: row.allow, deny: row.deny }]),
    );
  const inherited = toMap(ofCategory);

  for (const child of children) {
    const flat = flattenInheritance(
      inherited,
      toMap(rows.filter((row) => row.channelId === child.id)),
    );

    await tx
      .delete(schema.channelOverwrites)
      .where(eq(schema.channelOverwrites.channelId, child.id));
    if (flat.size === 0) continue;

    await tx.insert(schema.channelOverwrites).values(
      [...flat].map(([targetId, ow]) => ({
        channelId: child.id,
        targetId: BigInt(targetId),
        targetType: typeOf.get(targetId) ?? 'role',
        allow: ow.allow,
        deny: ow.deny,
      })),
    );
  }
}

export { canActOn, canManageRole };

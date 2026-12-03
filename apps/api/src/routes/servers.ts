/**
 * Server routes.
 *
 * Each one starts by checking the permission it needs and none trusts what the client says:
 * the client hides buttons, the server decides.
 *
 * **How people learn about changes.** What changes the server's structure —channels,
 * roles, overwrites, someone's roles— doesn't travel as a standalone event:
 * `invalidatePermissions` is called and each gateway rebuilds the whole view (`GUILD_CREATE`)
 * of whoever it has connected, with the channels they see and their permissions already
 * resolved. A standalone event can't carry "your permissions in this new channel" because
 * they're different for each one, and it would leave whoever loses access seeing a channel
 * that no longer exists for them. What is the same for everyone —name, icon, who joins and
 * who leaves— goes as a normal event.
 *
 * The `changes` keys of the audit log (`fields`, `icon`, `banner`, `role`, `overwrite`,
 * `reason`, `customInvite`, `before`, `after`) are stored: see the notes.
 */
import { and, eq, inArray, schema, serverFor } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  INVITE_CODE_PATTERN,
  ErrorCode,
  Permission,
  timeoutMemberSchema,
  updateNicknameSchema,
  has,
  banSchema,
  confirmAvatarUploadSchema,
  createAvatarUploadSchema,
  createBannerUploadSchema,
  createChannelSchema,
  createGuildSchema,
  createInviteSchema,
  createRoleSchema,
  inviteLink,
  sendInviteSchema,
  listAuditSchema,
  pauseJoinsSchema,
  setCustomInviteSchema,
  transferOwnershipSchema,
  reorderRolesSchema,
  reorderSchema,
  snowflakeSchema,
  updateGuildSchema,
  updateRoleSchema,
  upsertOverwriteSchema,
  type GuildMember,
  type GuildRole,
  type PresenceCount,
  type Server,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  guildAnimationPolicy,
  confirmGroupIconUpload,
  confirmGuildBannerUpload,
  createGroupIconUpload,
  createGuildBannerUpload,
  assertGuildBannerAllowed,
} from '../avatars.js';
import { announceDm, closeConversation, removeFromGroup } from '../conversation-events.js';
import { findOrCreateDirectMessage } from '../conversations.js';
import { customInviteOf, setCustomInvite, removeCustomInvite } from '../custom-invite.js';
import { db } from '../db.js';
import { invalidateDiscovery } from '../discovery.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { invalidatePermissions, publishToGuild, publishToUser } from '../gateway.js';
import { toWebHeaders } from '../http.js';
import { acceptLanguageOf, localeOf } from '../locale.js';
import { onlineCountIn, invalidateOnlineCount } from '../online-count.js';
import { transferOwnership } from '../ownership.js';
import {
  requireChannelAccess,
  requireChannelPermission,
  requireGuildMembership,
  requireGuildPermission,
  missingPermissionError,
  notAThread,
} from '../permissions.js';
import { pauseJoins, resumeJoins, watchJoins } from '../raid-protection.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { sendMessage } from '../send-message.js';
import { toPublicUser } from '../serializers.js';
import {
  toInvite,
  audit,
  createGuild,
  deleteGuild,
  assertRoomForAnotherServer,
  isInviteLive,
  kickMember,
  serverMetaOf,
  memberOf,
  previewInvite,
  redeemInvite,
  resolveInvite,
  rolesOf,
} from '../servers.js';
import { requestContext, userActor } from '../services/actor.js';
import { listAuditLogsAs } from '../services/audit-log.js';
import {
  createChannelAs,
  deleteChannelAs,
  deleteOverwriteAs,
  reorderChannelsAs,
  setOverwriteAs,
} from '../services/channels.js';
import {
  createInviteAs,
  deleteInviteAs,
  listGuildInvitesAs,
  previewInviteAs,
} from '../services/invites.js';
import {
  banMemberAs,
  changeNicknameAs,
  kickMemberAs,
  listBansAs,
  requireServer,
  setMemberRoleAs,
  timeoutMemberAs,
  unbanMemberAs,
} from '../services/moderation.js';
import { createRoleAs, deleteRoleAs, reorderRolesAs, updateRoleAs } from '../services/roles.js';
import { requireSession } from '../session.js';
import { countJoin, countLeave } from '../stats/count.js';
import { removeFromVoice } from '../voice.js';
import { sendWelcome } from '../welcome.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const channelParams = z.object({ channelId: snowflakeSchema });
const roleParams = guildParams.extend({ roleId: snowflakeSchema });
const memberParams = guildParams.extend({ userId: snowflakeSchema });
const overwriteParams = channelParams.extend({ targetId: snowflakeSchema });
const inviteParams = z.object({ code: z.string().regex(INVITE_CODE_PATTERN) });

/** The server as the asker sees it. */
async function viewFor(guildId: bigint, userId: bigint): Promise<Server> {
  const view = await serverFor(db, guildId, userId);
  if (!view) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return view;
}

/** What's the same for everyone: it goes in `GUILD_UPDATE` (servers.ts). */
export { serverMetaOf };

function toRole(role: typeof schema.roles.$inferSelect): GuildRole {
  return {
    id: role.id.toString(),
    guildId: role.guildId.toString(),
    name: role.name,
    color: role.color,
    permissions: role.permissions.toString(),
    position: role.position,
    hoist: role.hoist,
    mentionable: role.mentionable,
    isEveryone: role.isEveryone,
    // Only on a bot's managed role (0.0.25, docs/03): the web shows it with a lock.
    ...(role.applicationId === null ? {} : { applicationId: role.applicationId.toString() }),
  };
}

export function registerServerRoutes(app: FastifyInstance): void {
  /**
   * Creating a server. Only with a registered account (docs/00): a guest can join, talk and
   * call, but not found communities with an account that lives in a browser and disappears
   * with it.
   */
  app.post('/api/v1/guilds', async (request, reply) => {
    const session = await requireSession(request);
    const { name, template, locale } = createGuildSchema.parse(request.body);

    if (session.isAnonymous) {
      throw new ApiError(ErrorCode.MISSING_ACCESS, 403, {
        account: 'Sign up to create servers.',
      });
    }

    // Before the daily limit: whoever is already in a hundred doesn't spend the day's quota on
    // an attempt that couldn't succeed.
    await assertRoomForAnotherServer(session.userId);
    await enforce(BUCKETS.createGuild, session.userId.toString(), reply);
    // The channels, in the language the dialog showed them in; if it doesn't say, in the
    // account's or their device's, and if it isn't one of ours, in English.
    const guildLocale =
      locale ?? (await localeOf(session.userId, acceptLanguageOf(request.headers)));
    const { guildId } = await createGuild(session.userId, name, template, guildLocale);
    // The creator is its first member: its first join in the statistics.
    countJoin(guildId);

    const payload = await viewFor(guildId, session.userId);
    await publishToUser(session.userId, GatewayEvent.GUILD_CREATE, payload);

    return reply.status(201).send(payload);
  });

  app.get('/api/v1/guilds/:guildId', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    await requireGuildMembership(BigInt(guildId), session.userId);
    return viewFor(BigInt(guildId), session.userId);
  });

  /**
   * How many are online and how many members, for the rail's tooltip. Only to members.
   * Online is the same number as the invites' (`online-count.ts`: one minute of cache and at most
   * the first 5000 members), so it's to get an idea, not an exact count.
   */
  app.get('/api/v1/guilds/:guildId/presence-count', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await enforce(BUCKETS.onlineCount, session.userId.toString(), reply);

    await requireGuildMembership(BigInt(guildId), session.userId);
    const [guild] = await db
      .select({ memberCount: schema.guilds.memberCount })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(guildId)))
      .limit(1);
    if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    return {
      memberCount: guild.memberCount,
      onlineCount: await onlineCountIn(BigInt(guildId)),
    } satisfies PresenceCount;
  });

  app.patch('/api/v1/guilds/:guildId', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const changes = updateGuildSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));

    // The welcome channel has to belong to this server and be a text one.
    if (changes.systemChannelId != null) {
      const [channel] = await db
        .select({ type: schema.channels.type })
        .from(schema.channels)
        .where(
          and(
            eq(schema.channels.id, BigInt(changes.systemChannelId)),
            eq(schema.channels.guildId, BigInt(guildId)),
          ),
        )
        .limit(1);
      if (channel?.type !== 'text') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    }

    // The safety settings from before, for the audit log (field by field, docs/02).
    const [current] = await db
      .select({
        verificationLevel: schema.guilds.verificationLevel,
        minAccountAgeSeconds: schema.guilds.minAccountAgeSeconds,
        raidAlerts: schema.guilds.raidAlerts,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(guildId)))
      .limit(1);
    if (!current) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

    const { verificationLevel, minAccountAgeSeconds, raidAlerts, ...general } = changes;
    const safety = { verificationLevel, minAccountAgeSeconds, raidAlerts };
    const safetyChanges = Object.fromEntries(
      (Object.keys(safety) as (keyof typeof safety)[]).flatMap((field) =>
        safety[field] === undefined || safety[field] === current[field]
          ? []
          : [[field, { before: current[field], after: safety[field] }]],
      ),
    );

    await db
      .update(schema.guilds)
      .set({
        ...(verificationLevel === undefined ? {} : { verificationLevel }),
        ...(minAccountAgeSeconds === undefined ? {} : { minAccountAgeSeconds }),
        ...(raidAlerts === undefined ? {} : { raidAlerts }),
        ...(changes.name === undefined ? {} : { name: changes.name }),
        ...(changes.systemChannelId === undefined
          ? {}
          : {
              systemChannelId:
                changes.systemChannelId === null ? null : BigInt(changes.systemChannelId),
            }),
        ...(changes.defaultMessageNotifications === undefined
          ? {}
          : { defaultMessageNotifications: changes.defaultMessageNotifications }),
        ...(changes.welcomeMessages === undefined
          ? {}
          : { welcomeMessages: changes.welcomeMessages }),
      })
      .where(eq(schema.guilds.id, BigInt(guildId)));

    if (Object.values(general).some((value) => value !== undefined)) {
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'guild_update',
        changes: { fields: { before: null, after: general } },
      });
    }
    // Safety, separately and with the previous values (docs/02, raid protection).
    if (Object.keys(safetyChanges).length > 0) {
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'guild_safety_update',
        changes: safetyChanges,
      });
    }

    const payload = await serverMetaOf(BigInt(guildId));
    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_UPDATE, payload);
    // If it's listed in Discovery, its card carries the new name without waiting for the minute.
    await invalidateDiscovery();
    return payload;
  });

  /**
   * Deleting the server. Only the owner, and the interface asks to type the name first: it's
   * the only action in the whole application that can't be undone (docs/00).
   */
  app.delete('/api/v1/guilds/:guildId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    const access = await requireGuildMembership(BigInt(guildId), session.userId);
    await requireServer(BigInt(guildId));
    if (access.ownerId !== session.userId.toString()) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
        owner: 'Only the owner can delete the server.',
      });
    }

    await deleteGuild(BigInt(guildId));
    await invalidateDiscovery();
    await invalidatePermissions(BigInt(guildId));
    // Through the server's channel, which is where all its members listen at once.
    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_DELETE, { id: guildId });

    return reply.status(204).send();
  });

  /**
   * Transferring the ownership (docs/02, ownership transfer): only the owner, to another
   * member with a registered account, with their password (and the 2FA code). Everyone learns
   * it with `GUILD_UPDATE` and the rebuilt view; it goes to the audit log.
   */
  app.put('/api/v1/guilds/:guildId/owner', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const input = transferOwnershipSchema.parse(request.body);

    const access = await requireGuildMembership(BigInt(guildId), session.userId);
    await requireServer(BigInt(guildId));
    if (access.ownerId !== session.userId.toString()) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
        owner: 'Only the owner can transfer the server.',
      });
    }
    // Each attempt is a guess at the password: its own bucket, before checking it.
    await enforce(BUCKETS.transferOwnership, session.userId.toString(), reply);

    return transferOwnership(BigInt(guildId), session.userId, input, toWebHeaders(request));
  });

  // --- Raid protection (docs/02) ---

  /**
   * Pausing joins: 1 h, 6 h, 24 h or until resumed. With `MANAGE_GUILD`, like the rest of
   * the server's safety. Invites remain; only joining is rejected.
   */
  app.put('/api/v1/guilds/:guildId/join-pause', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { durationSeconds } = pauseJoinsSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await enforce(BUCKETS.pauseJoins, session.userId.toString(), reply);

    await pauseJoins(BigInt(guildId), session.userId, durationSeconds);
    return serverMetaOf(BigInt(guildId));
  });

  /** Resuming them, whoever paused them (the automatic alert too). */
  app.delete('/api/v1/guilds/:guildId/join-pause', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await enforce(BUCKETS.pauseJoins, session.userId.toString(), reply);

    await resumeJoins(BigInt(guildId), session.userId);
    return serverMetaOf(BigInt(guildId));
  });

  /** Asks for permission to upload the icon. The same path as the avatar. */
  app.post('/api/v1/guilds/:guildId/icon', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { format, size } = createAvatarUploadSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    return createGroupIconUpload(
      BigInt(guildId),
      format,
      size,
      await guildAnimationPolicy(BigInt(guildId)),
    );
  });

  /** Checks what was really uploaded and, only then, sets it as the icon. */
  app.put('/api/v1/guilds/:guildId/icon', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { key } = confirmAvatarUploadSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    const iconUrl = await confirmGroupIconUpload(
      BigInt(guildId),
      key,
      await guildAnimationPolicy(BigInt(guildId)),
    );

    await db
      .update(schema.guilds)
      .set({ iconUrl })
      .where(eq(schema.guilds.id, BigInt(guildId)));
    await audit({
      guildId: BigInt(guildId),
      actorId: session.userId,
      action: 'guild_update',
      changes: { icon: { before: null, after: iconUrl } },
    });

    const payload = await serverMetaOf(BigInt(guildId));
    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_UPDATE, payload);
    return payload;
  });

  /**
   * Asks for permission to upload the banner: `MANAGE_GUILD` and Tier 1 or more (docs/06).
   * With the tier, animated too. The size goes signed.
   */
  app.post('/api/v1/guilds/:guildId/banner', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { format, size } = createBannerUploadSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await assertGuildBannerAllowed(BigInt(guildId));
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    return createGuildBannerUpload(BigInt(guildId), format, size);
  });

  /** Checks what was uploaded and sets it as the banner; the whole server sees it right away. */
  app.put('/api/v1/guilds/:guildId/banner', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { key } = confirmAvatarUploadSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await assertGuildBannerAllowed(BigInt(guildId));
    const bannerUrl = await confirmGuildBannerUpload(BigInt(guildId), key);

    await db
      .update(schema.guilds)
      .set({ bannerUrl })
      .where(eq(schema.guilds.id, BigInt(guildId)));
    await audit({
      guildId: BigInt(guildId),
      actorId: session.userId,
      action: 'guild_update',
      changes: { banner: { before: null, after: bannerUrl } },
    });

    const payload = await serverMetaOf(BigInt(guildId));
    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_UPDATE, payload);
    return payload;
  });

  /** Removing the banner. Always possible, also without a tier: it's what one already had. */
  app.delete('/api/v1/guilds/:guildId/banner', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));

    const [current] = await db
      .select({ bannerUrl: schema.guilds.bannerUrl })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(guildId)))
      .limit(1);
    if (current?.bannerUrl != null) {
      await db
        .update(schema.guilds)
        .set({ bannerUrl: null })
        .where(eq(schema.guilds.id, BigInt(guildId)));
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'guild_update',
        changes: { banner: { before: current.bannerUrl, after: null } },
      });
    }

    const payload = await serverMetaOf(BigInt(guildId));
    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_UPDATE, payload);
    return payload;
  });

  /** Leaving a server. The owner can't: they have to delete it first. */
  app.delete('/api/v1/guilds/:guildId/members/@me', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    const access = await requireGuildMembership(BigInt(guildId), session.userId);
    // A group is left through its route (it notifies the others); a DM isn't left.
    await requireServer(BigInt(guildId));
    if (access.ownerId === session.userId.toString()) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
        owner: 'The owner can’t leave their own server.',
      });
    }

    await kickMember(BigInt(guildId), session.userId);
    countLeave(BigInt(guildId));
    // Whoever stops being a member also leaves their voice channel (and their LiveKit room).
    await removeFromVoice(guildId, session.userId.toString());
    await invalidatePermissions(BigInt(guildId), session.userId);

    await publishToGuild(BigInt(guildId), GatewayEvent.GUILD_MEMBER_REMOVE, {
      guildId,
      userId: session.userId.toString(),
    });
    await publishToUser(session.userId, GatewayEvent.GUILD_DELETE, { id: guildId });

    return reply.status(204).send();
  });

  // --- Channels ---

  app.post('/api/v1/guilds/:guildId/channels', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const body = createChannelSchema.parse(request.body);

    // The permission, the server's bucket (it's the server that fills up with channels), the
    // plan's cap, the audit row and the rebuilt views: the channel services (services/channels.ts).
    const channel = await createChannelAs(
      userActor(session),
      BigInt(guildId),
      body,
      requestContext(request, reply),
    );

    // The creator gets it back as they'll see it, permissions included.
    const view = await viewFor(BigInt(guildId), session.userId);
    const created = view.channels.find((c) => c.id === channel.id.toString());
    return reply.status(201).send(created ?? null);
  });

  /** Reordering channels and moving them between categories, all in one call. */
  app.patch('/api/v1/guilds/:guildId/channels', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { items } = reorderSchema.parse(request.body);

    // Changing category changes the inherited permissions (docs/04): services/channels.ts.
    await reorderChannelsAs(userActor(session), BigInt(guildId), items);

    return reply.status(204).send();
  });

  /**
   * Deleting a server channel, or, as in Discord (docs/12), closing a DM or leaving a group:
   * for the asker, it's removing it from their list. A DM is only hidden (docs/02, closing a DM);
   * in a group it's the same as `DELETE …/recipients/@me`. Being inside is enough, and both are
   * idempotent in what's seen: closing again does nothing, and whoever already left gets 404, like
   * anyone who isn't a member.
   */
  app.delete('/api/v1/channels/:channelId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    const conversationAccess = await requireChannelAccess(BigInt(channelId), session.userId);
    if (conversationAccess.guildType !== 'server') {
      await enforce(BUCKETS.closeConversation, session.userId.toString(), reply);
      if (conversationAccess.guildType === 'dm') {
        await closeConversation(conversationAccess.guildId, BigInt(channelId), session.userId);
      } else {
        await removeFromGroup(BigInt(channelId), session.userId, session.userId);
      }
      return reply.status(204).send();
    }

    // A server's channel with `MANAGE_CHANNELS`, or a thread with `MANAGE_THREADS` and its own
    // event (docs/02, threads): services/channels.ts.
    await deleteChannelAs(userActor(session), BigInt(channelId), requestContext(request, reply));

    return reply.status(204).send();
  });

  /** A channel's overwrites, to edit them. Only whoever can change them. */
  app.get('/api/v1/channels/:channelId/permissions', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);

    notAThread(
      await requireChannelPermission(BigInt(channelId), session.userId, Permission.MANAGE_ROLES),
    );

    const rows = await db
      .select()
      .from(schema.channelOverwrites)
      .where(eq(schema.channelOverwrites.channelId, BigInt(channelId)))
      .limit(500);

    return rows.map((row) => ({
      targetId: row.targetId.toString(),
      targetType: row.targetType,
      allow: row.allow.toString(),
      deny: row.deny.toString(),
    }));
  });

  // --- Roles ---

  app.get('/api/v1/guilds/:guildId/roles', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    await requireGuildMembership(BigInt(guildId), session.userId);
    return (await rolesOf(BigInt(guildId))).map(toRole);
  });

  // `MANAGE_ROLES`, the hierarchy, no escalation, @everyone's rules and the managed role, the
  // audit row and the rebuilt views: the role services (services/roles.ts).

  app.post('/api/v1/guilds/:guildId/roles', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const body = createRoleSchema.parse(request.body);

    const role = await createRoleAs(userActor(session), BigInt(guildId), body);

    return reply.status(201).send(toRole(role));
  });

  /** Reordering roles: the whole hierarchy at once. */
  app.patch('/api/v1/guilds/:guildId/roles', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { items } = reorderRolesSchema.parse(request.body);

    await reorderRolesAs(userActor(session), BigInt(guildId), items);

    return reply.status(204).send();
  });

  app.patch('/api/v1/guilds/:guildId/roles/:roleId', async (request) => {
    const session = await requireSession(request);
    const { guildId, roleId } = roleParams.parse(request.params);
    const changes = updateRoleSchema.parse(request.body);

    return toRole(await updateRoleAs(userActor(session), BigInt(guildId), BigInt(roleId), changes));
  });

  app.delete('/api/v1/guilds/:guildId/roles/:roleId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, roleId } = roleParams.parse(request.params);

    await deleteRoleAs(userActor(session), BigInt(guildId), BigInt(roleId));

    return reply.status(204).send();
  });

  app.put('/api/v1/guilds/:guildId/members/:userId/roles/:roleId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId, roleId } = memberParams
      .extend({ roleId: snowflakeSchema })
      .parse(request.params);

    await setMemberRoleAs(
      userActor(session),
      BigInt(guildId),
      BigInt(userId),
      BigInt(roleId),
      false,
    );

    return reply.status(204).send();
  });

  app.delete('/api/v1/guilds/:guildId/members/:userId/roles/:roleId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId, roleId } = memberParams
      .extend({ roleId: snowflakeSchema })
      .parse(request.params);

    await setMemberRoleAs(
      userActor(session),
      BigInt(guildId),
      BigInt(userId),
      BigInt(roleId),
      true,
    );

    return reply.status(204).send();
  });

  // --- Per-channel overwrites ---

  /**
   * Setting an overwrite: `MANAGE_ROLES` in the channel, nothing one doesn't have and a target
   * below oneself (services/channels.ts). From the app, what's seen wins: the Discord bits a bot
   * wrote go back to NULL (docs/04).
   */
  app.put('/api/v1/channels/:channelId/permissions/:targetId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, targetId } = overwriteParams.parse(request.params);
    const body = upsertOverwriteSchema.parse(request.body);

    await setOverwriteAs(userActor(session), BigInt(channelId), {
      targetId: BigInt(targetId),
      targetType: body.targetType,
      allow: body.allow,
      deny: body.deny,
    });

    return reply.status(204).send();
  });

  /** Removing one: the same rules (removing one that denies something is granting it). */
  app.delete('/api/v1/channels/:channelId/permissions/:targetId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, targetId } = overwriteParams.parse(request.params);

    await deleteOverwriteAs(userActor(session), BigInt(channelId), BigInt(targetId));

    return reply.status(204).send();
  });

  // --- Invites ---

  // `CREATE_INVITE`, only in a server, the server's bucket and the audit row: the invite
  // services (services/invites.ts), like listing, looking one up and revoking.
  app.post('/api/v1/channels/:channelId/invites', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const body = createInviteSchema.parse(request.body ?? {});

    const invite = await createInviteAs(
      userActor(session),
      BigInt(channelId),
      body,
      requestContext(request, reply),
    );

    return reply.status(201).send(toInvite(invite));
  });

  app.get('/api/v1/guilds/:guildId/invites', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    return listGuildInvitesAs(userActor(session), BigInt(guildId));
  });

  /**
   * Where a code leads, without joining yet: the "you've been invited" screen and an invite
   * card in a message. With its own limit: a channel with many cards asks for several at
   * once (the client groups them by code), but nobody needs hundreds per minute, and that way
   * it can't be used to try codes.
   */
  app.get('/api/v1/invites/:code', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = inviteParams.parse(request.params);
    return previewInviteAs(userActor(session), code, requestContext(request, reply));
  });

  /**
   * The same view without a session: the invite page for whoever arrives without an account
   * and the web's Worker that sets the link preview in other apps (docs/01). What it returns
   * is already what anyone with the code can see. The limit, per IP, is set by server.ts's
   * hook; the response isn't cached in the browser (the numbers change), and the Worker
   * keeps it a few minutes in Cloudflare.
   */
  app.get('/api/v1/public/invites/:code', async (request, reply) => {
    const { code } = inviteParams.parse(request.params);
    const view = await previewInvite(code);
    return reply.header('cache-control', 'no-store').send(view);
  });

  /**
   * Sending an invite by direct message, from the invite dialog: to a friend (the DM is opened
   * if it didn't exist) or to a private conversation you're already in.
   *
   * It's a normal message with the link (the client renders it as a card), but through its
   * own route for two things message sending doesn't check: that the sender can create
   * invites in that server, and a limit that prevents using it to mass-send it to the whole
   * friend list.
   */
  app.post('/api/v1/invites/:code/messages', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = inviteParams.parse(request.params);
    const recipient = sendInviteSchema.parse(request.body);

    const invite = await resolveInvite(code);
    if (!invite || !isInviteLive(invite)) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);

    // The same permission as creating it, and in the same channel: whoever can't invite can't
    // hand out someone else's invite. The custom invite belongs to the server, not to a
    // channel: being able to invite in the server is enough.
    if (invite.isCustom || invite.channelId === null) {
      await requireGuildPermission(invite.guildId, session.userId, Permission.CREATE_INVITE);
    } else {
      await requireChannelPermission(invite.channelId, session.userId, Permission.CREATE_INVITE);
    }
    await enforce(BUCKETS.inviteSend, session.userId.toString(), reply);

    let channelId: bigint;
    if ('userId' in recipient) {
      // With any DM's rules (docs/02, who can message you), and its limit for opening a
      // new one. If it didn't exist, it's opened here.
      const conversation = await findOrCreateDirectMessage(
        session.userId,
        BigInt(recipient.userId),
        session.account,
        () => enforce(BUCKETS.dmCreate, session.userId.toString(), reply),
      );
      await announceDm(conversation, session.userId);
      channelId = conversation.channelId;
    } else {
      channelId = BigInt(recipient.channelId);
    }

    const access = await requireChannelPermission(
      channelId,
      session.userId,
      Permission.SEND_MESSAGES,
    );
    // To a DM or a group. Not to a server channel: pasting the link is for that.
    const [conversationRow] = await db
      .select({ type: schema.guilds.type })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, access.guildId))
      .limit(1);
    if (conversationRow?.type === 'server') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

    await enforce(BUCKETS.message, `${channelId.toString()}:${session.userId.toString()}`, reply);

    const message = await sendMessage({
      guildId: access.guildId,
      channelId,
      authorId: session.userId,
      permissions: access.permissions,
      guildType: access.guildType,
      // Its `direct_messages` limit is checked inside, as with any message to a DM or a group.
      account: session.account,
      // Whoever has the DM closed gets it reopened, as with any message.
      reopenDmWith: access.reopenDmWith,
      acceptRequestWith: access.acceptRequestWith,
      content: inviteLink(env.WEB_ORIGIN, invite.code),
      log: request.log,
    });

    return reply.status(201).send({ channelId: channelId.toString(), message });
  });

  /** Joining with a code. It's the only route that puts someone in a server. */
  app.post('/api/v1/invites/:code', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = inviteParams.parse(request.params);

    await enforce(BUCKETS.global, session.userId.toString(), reply);
    const { invite, joined: isNew } = await redeemInvite(code, session.userId);

    const payload = await viewFor(invite.guildId, session.userId);

    if (isNew) {
      // The custom invite without a welcome channel counts without a channel, like a standalone join.
      countJoin(invite.guildId, {
        inviterId: invite.inviterId,
        channelId: invite.channelId ?? 0n,
      });
      await publishToUser(session.userId, GatewayEvent.GUILD_CREATE, payload);
      const member = await memberOf(invite.guildId, session.userId);
      if (member) await publishToGuild(invite.guildId, GatewayEvent.GUILD_MEMBER_ADD, member);
      await invalidateOnlineCount(invite.guildId);
      await sendWelcome(invite.guildId, session.userId);
      // The raid alert, in the background: whoever joins neither waits nor fails (docs/02).
      void watchJoins(invite.guildId, session.userId);
    }

    return payload;
  });

  // --- Custom invite (Tier 2, docs/06) ---

  /**
   * The server's custom invite and how many joined through it. It's returned even if the
   * server dropped a tier: it stays stored, and the web says it doesn't work.
   *
   * Read by whoever manages it (Settings) and whoever can invite in the server (the invite
   * dialog offers it first): it's the same permission as sending it by DM, and the link is
   * public, so it says nothing anyone who has it doesn't already know.
   */
  app.get('/api/v1/guilds/:guildId/custom-invite', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    const access = await requireGuildMembership(BigInt(guildId), session.userId);
    if (
      !has(access.permissions, Permission.MANAGE_GUILD) &&
      !has(access.permissions, Permission.CREATE_INVITE)
    ) {
      throw missingPermissionError(access.member);
    }
    await requireServer(BigInt(guildId));
    return customInviteOf(BigInt(guildId));
  });

  /**
   * Setting or changing it: `MANAGE_GUILD` and Tier 2. With its own per-user limit: each
   * attempt says whether a name is taken, and it mustn't serve to try them.
   */
  app.put('/api/v1/guilds/:guildId/custom-invite', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { code } = setCustomInviteSchema.parse(request.body);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));
    await enforce(BUCKETS.customInvite, session.userId.toString(), reply);

    const { previous: before, current: updated } = await setCustomInvite(BigInt(guildId), code);
    if (before !== updated.code) {
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'guild_update',
        changes: { customInvite: { before, after: updated.code } },
      });
    }
    return updated;
  });

  /** Removing it. Always possible, also without a tier, like the banner. */
  app.delete('/api/v1/guilds/:guildId/custom-invite', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    await requireServer(BigInt(guildId));

    const before = await removeCustomInvite(BigInt(guildId));
    if (before !== null) {
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'guild_update',
        changes: { customInvite: { before, after: null } },
      });
    }
    return reply.status(204).send();
  });

  /** Revoking an invite: whoever manages the server, or whoever created it. */
  app.delete('/api/v1/invites/:code', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = inviteParams.parse(request.params);

    await deleteInviteAs(userActor(session), code);

    return reply.status(204).send();
  });

  // --- Moderation ---

  app.delete('/api/v1/guilds/:guildId/members/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = memberParams.parse(request.params);

    await kickMemberAs(userActor(session), BigInt(guildId), BigInt(userId));

    return reply.status(204).send();
  });

  /**
   * Timing someone out (Discord's *timeout*; docs/04, timeouts): `seconds` from now, with
   * the server's clock. `MODERATE_MEMBERS` and hierarchy; never the owner or an administrator.
   * Returns their member entry, which is also what reaches everyone through the gateway.
   */
  app.put('/api/v1/guilds/:guildId/members/:userId/timeout', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = memberParams.parse(request.params);
    const body = timeoutMemberSchema.parse(request.body);

    return timeoutMemberAs(
      userActor(session),
      BigInt(guildId),
      BigInt(userId),
      new Date(Date.now() + body.seconds * 1000),
      requestContext(request, reply),
      { reason: body.reason ?? null },
    );
  });

  /** Removing the timeout early: the same as for setting it. */
  app.delete('/api/v1/guilds/:guildId/members/:userId/timeout', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = memberParams.parse(request.params);

    await timeoutMemberAs(
      userActor(session),
      BigInt(guildId),
      BigInt(userId),
      null,
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });

  // --- Nicknames (docs/02, nicknames) ---

  /**
   * Your nickname in this server, with `CHANGE_NICKNAME`: `{ nick }`, and `null` or empty
   * removes it. Like Discord's `PATCH /guilds/{id}/members/@me`. Returns your member entry as
   * it ended up, which is also what reaches everyone through the gateway.
   */
  app.patch('/api/v1/guilds/:guildId/members/@me', async (request, reply): Promise<GuildMember> => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { nick } = updateNicknameSchema.parse(request.body);

    return changeNicknameAs(
      userActor(session),
      BigInt(guildId),
      session.userId,
      nick,
      requestContext(request, reply),
    );
  });

  /**
   * Someone else's nickname, with `MANAGE_NICKNAMES` and above in the hierarchy (docs/04): the
   * owner's, only the owner. With your own id it's the same as `@me`.
   */
  app.patch(
    '/api/v1/guilds/:guildId/members/:userId',
    async (request, reply): Promise<GuildMember> => {
      const session = await requireSession(request);
      const { guildId, userId } = memberParams.parse(request.params);
      const { nick } = updateNicknameSchema.parse(request.body);

      return changeNicknameAs(
        userActor(session),
        BigInt(guildId),
        BigInt(userId),
        nick,
        requestContext(request, reply),
      );
    },
  );

  app.put('/api/v1/guilds/:guildId/bans/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = memberParams.parse(request.params);
    const body = banSchema.parse(request.body ?? {});

    await banMemberAs(userActor(session), BigInt(guildId), BigInt(userId), {
      reason: body.reason ?? null,
      expiresAt: body.expiresAt == null ? null : new Date(body.expiresAt),
    });

    return reply.status(204).send();
  });

  app.delete('/api/v1/guilds/:guildId/bans/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = memberParams.parse(request.params);

    await unbanMemberAs(userActor(session), BigInt(guildId), BigInt(userId));

    return reply.status(204).send();
  });

  /** The banned users, with their entry: to show who and not a number. */
  app.get('/api/v1/guilds/:guildId/bans', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);

    const rows = await listBansAs(userActor(session), BigInt(guildId));

    return rows.map(({ ban, user }) => ({
      user,
      moderatorId: ban.moderatorId?.toString() ?? null,
      reason: ban.reason,
      expiresAt: ban.expiresAt?.toISOString() ?? null,
      createdAt: ban.createdAt.toISOString(),
    }));
  });

  app.get('/api/v1/guilds/:guildId/audit-logs', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const query = listAuditSchema.parse(request.query);

    // `VIEW_AUDIT_LOG` and the page: the audit log service (services/audit-log.ts).
    const rows = await listAuditLogsAs(userActor(session), BigInt(guildId), {
      before: query.before === undefined ? undefined : BigInt(query.before),
      limit: query.limit,
    });

    // Who did it, with name and face: "who did this?" is the question.
    const actorIds = [...new Set(rows.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
    const actors =
      actorIds.length === 0
        ? []
        : await db
            .select()
            .from(schema.users)
            .where(inArray(schema.users.id, actorIds))
            .limit(actorIds.length);
    const actorById = new Map(actors.map((actor) => [actor.id.toString(), toPublicUser(actor)]));

    return rows.map((row) => ({
      id: row.id.toString(),
      actor: row.actorId ? (actorById.get(row.actorId.toString()) ?? null) : null,
      action: row.action,
      targetId: row.targetId?.toString() ?? null,
      changes: row.changes,
      createdAt: row.createdAt.toISOString(),
    }));
  });
}

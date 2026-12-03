/**
 * `/api/v10`: managing a server (Klang 0.0.26, U19; docs/12, 14.4): its channels and their
 * overwrites, and its roles. Every action goes through the channel and role services
 * (services/channels.ts, services/roles.ts) with the bot as the actor: the same permissions,
 * hierarchy and no-escalation rule as a person's, the same audit rows (with `X-Audit-Log-Reason`)
 * and the same rebuilt views, which the bot gateway turns into Discord's `CHANNEL_*` and
 * `GUILD_ROLE_*` events. The routes only validate, translate the ids and the bits, and convert.
 */
import {
  apiChannelTypeOf,
  apiError,
  ApiJsonError,
  ApiAuditLogEvent,
  apiIdSchema,
  auditActionsFor,
  auditLogQuerySchema,
  auditLogReasonOf,
  channelPositionsBodySchema,
  createChannelBodySchema,
  createInviteBodySchema,
  getInviteQuerySchema,
  createRoleBodySchema,
  invalidFormBody,
  MAPPED_AUDIT_ACTIONS,
  modifyChannelBodySchema,
  modifyRoleBodySchema,
  putOverwriteBodySchema,
  roleIdFromApi,
  rolePositionChanges,
  rolePositionsBodySchema,
  toApiAuditLog,
  toApiAuditLogEntry,
  toApiChannel,
  toApiInvite,
  toApiInvitePreview,
  toApiRole,
  toApiThread,
  toApiUser,
  type ApiOverwriteInput,
  type GuildIdContext,
  type RoleApiInput,
} from '@klang/bot-api';
import { ErrorCode, INVITE_CODE_PATTERN, threadNameSchema } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { requireChannelAccess, type ChannelAccess } from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { resolveInvite, rolesOf, toInvite } from '../servers.js';
import { accessAs } from '../services/actor.js';
import { listAuditLogsAs } from '../services/audit-log.js';
import {
  createChannelAs,
  deleteChannelAs,
  deleteOverwriteAs,
  reorderChannelsAs,
  replaceOverwritesAs,
  setOverwriteAs,
  updateChannelAs,
  type OverwriteInput,
} from '../services/channels.js';
import {
  createInviteAs,
  deleteInviteAs,
  listChannelInvitesAs,
  listGuildInvitesAs,
  previewInviteAs,
} from '../services/invites.js';
import {
  createRoleAs,
  deleteRoleAs,
  reorderRolesAs,
  updateRoleAs,
  type RoleInput,
} from '../services/roles.js';
import { updateThread } from '../threads.js';

import { botActor, botContext, botOf, spendManage, spendRead } from './context.js';
import { MANAGE_BUCKETS, READ_BUCKETS } from './limits.js';
import { apiInput, BotApiResponseError } from './plugin.js';
import {
  channelSource,
  everyoneRoleIdOf,
  invitePartsOf,
  publicUsersById,
  overwritesOf,
  requireBotServer,
  roleSource,
  threadOf,
} from './reads.js';

type ChannelRow = ChannelAccess['channel'];

const guildParams = z.object({ id: apiIdSchema });
const channelParams = z.object({ channelId: apiIdSchema });
const overwriteParams = channelParams.extend({ targetId: apiIdSchema });
const roleParams = guildParams.extend({ roleId: apiIdSchema });
const inviteParams = z.object({ code: z.string().min(1).max(64) });
/** A thread's name as the app normalizes it (threads.ts in @klang/shared). */
const threadNameBody = z.object({ name: threadNameSchema });

function reasonOf(request: FastifyRequest): string | null {
  return auditLogReasonOf(request.headers['x-audit-log-reason']);
}

function bodyProblem(path: string, message: string): BotApiResponseError {
  return new BotApiResponseError(invalidFormBody([{ path: [path], code: 'custom', message }]));
}

async function contextOf(guildId: bigint): Promise<GuildIdContext> {
  return { guildId: guildId.toString(), everyoneRoleId: await everyoneRoleIdOf(guildId) };
}

/** A bot's overwrite as the services take it: `@everyone` from the guild's id. */
function overwriteInputOf(context: GuildIdContext, overwrite: ApiOverwriteInput): OverwriteInput {
  const target =
    overwrite.type === 'role'
      ? (roleIdFromApi(context, overwrite.id) ?? overwrite.id)
      : overwrite.id;
  return {
    targetId: BigInt(target),
    targetType: overwrite.type,
    allow: overwrite.allow,
    deny: overwrite.deny,
    compatAllow: overwrite.compatAllow,
    compatDeny: overwrite.compatDeny,
  };
}

/** A bot's role fields as the role services take them. */
function roleInputOf(body: RoleApiInput): RoleInput {
  return {
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.color === undefined ? {} : { color: body.color }),
    ...(body.permissions === undefined
      ? {}
      : { permissions: body.permissions.klang, compatPermissions: body.permissions.compat }),
    ...(body.hoist === undefined ? {} : { hoist: body.hoist }),
    ...(body.mentionable === undefined ? {} : { mentionable: body.mentionable }),
  };
}

/** A server channel as the bot reads it, with its overwrites flattened (as `GET`). */
async function apiChannel(context: GuildIdContext, row: ChannelRow) {
  const overwrites = await overwritesOf(row.parentId === null ? [row.id] : [row.id, row.parentId]);
  return toApiChannel(context, channelSource(row, overwrites));
}

/**
 * The channel a route acts on, as the bot sees it: a server's channel or thread. One it can't
 * see is `10003` (as everywhere); its DM is Discord's "not for this channel type".
 */
async function serverChannel(request: FastifyRequest, channelId: bigint): Promise<ChannelAccess> {
  const access = await requireChannelAccess(channelId, botOf(request).principal.applicationId);
  if (access.guildType !== 'server') {
    throw new BotApiResponseError(
      apiError(400, ApiJsonError.INVALID_CHANNEL_TYPE, 'Cannot execute action on a DM channel'),
    );
  }
  return access;
}

/** Changing a thread through `PATCH /channels/{id}`: its name and `locked` (threads.ts). */
async function modifyThread(
  request: FastifyRequest,
  reply: FastifyReply,
  access: ChannelAccess,
  body: z.output<typeof modifyChannelBodySchema>,
) {
  for (const [field, path] of [
    ['topic', 'topic'],
    ['parentId', 'parent_id'],
    ['overwrites', 'permission_overwrites'],
    ['position', 'position'],
    ['userLimit', 'user_limit'],
    ['nsfw', 'nsfw'],
    ['type', 'type'],
  ] as const) {
    if (body[field] !== undefined) throw bodyProblem(path, 'A thread doesn’t have this.');
  }
  // A thread's slowmode is its channel's (docs/04): only "none" says nothing.
  if (body.rateLimitPerUser !== undefined && body.rateLimitPerUser !== 0) {
    throw bodyProblem('rate_limit_per_user', 'A thread takes its channel’s slowmode.');
  }
  const actor = botActor(request);
  await botContext(request, reply).rateLimit(BUCKETS.threadManage, actor.userId.toString());
  // `archived` is accepted and does nothing: Klang's threads archive on their own after a week
  // without messages, and come back when someone writes (docs.klang.gg, differences).
  const thread = await updateThread({
    access: accessAs(actor, access),
    userId: actor.userId,
    name: body.name === undefined ? undefined : apiInput(threadNameBody, { name: body.name }).name,
    locked: body.locked,
    log: request.log,
    reason: reasonOf(request),
  });
  return toApiThread(thread, { rateLimitPerUser: access.parent?.rateLimitPerUser });
}

export function registerManagementRoutes(app: FastifyInstance): void {
  // --- Channels ---

  /** Creating a channel: text, voice or a category, with its overwrites if it brings them. */
  app.post('/guilds/:id/channels', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const body = apiInput(createChannelBodySchema, request.body);
    const guildId = BigInt(id);
    const context = await contextOf(guildId);
    const row = await createChannelAs(
      botActor(request),
      guildId,
      { type: body.type, name: body.name, topic: body.topic, parentId: body.parentId },
      botContext(request, reply),
      {
        reason: reasonOf(request),
        settings: body.settings,
        overwrites: body.overwrites.map((overwrite) => overwriteInputOf(context, overwrite)),
        ...(body.position === null ? {} : { position: body.position }),
      },
    );
    return reply.status(201).send(await apiChannel(context, row));
  });

  /**
   * Changing a channel: a server's (name, topic, category, slowmode, age restriction, user
   * limit, position and all its overwrites at once) or a thread (its name and `locked`).
   */
  app.patch('/channels/:channelId', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const body = apiInput(modifyChannelBodySchema, request.body);
    const id = BigInt(channelId);
    const access = await serverChannel(request, id);
    if (access.channel.type === 'thread') return modifyThread(request, reply, access, body);

    const channelType = access.channel.type;
    if (body.type !== undefined && body.type !== channelType) {
      throw bodyProblem(
        'type',
        `Klang doesn’t convert channels: this one stays a ${String(apiChannelTypeOf(channelType))}.`,
      );
    }
    if (body.archived !== undefined || body.locked !== undefined) {
      throw bodyProblem(body.archived === undefined ? 'locked' : 'archived', 'Only for threads.');
    }
    await spendManage(request, reply, MANAGE_BUCKETS.channels, access.guildId);
    const context = await contextOf(access.guildId);
    const row = await updateChannelAs(
      botActor(request),
      id,
      {
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.topic === undefined ? {} : { topic: body.topic }),
        ...(body.parentId === undefined ? {} : { parentId: body.parentId }),
        ...(body.rateLimitPerUser === undefined ? {} : { rateLimitPerUser: body.rateLimitPerUser }),
        ...(body.nsfw === undefined ? {} : { nsfw: body.nsfw }),
        ...(body.userLimit === undefined ? {} : { userLimit: body.userLimit }),
      },
      {
        reason: reasonOf(request),
        ...(body.position === undefined ? {} : { position: body.position }),
        ...(body.overwrites === undefined
          ? {}
          : {
              overwrites: body.overwrites.map((overwrite) => overwriteInputOf(context, overwrite)),
            }),
      },
    );
    return apiChannel(context, row);
  });

  /** Deleting a channel (`MANAGE_CHANNELS`) or a thread (`MANAGE_THREADS`): answers it, as it was. */
  app.delete('/channels/:channelId', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const id = BigInt(channelId);
    const access = await serverChannel(request, id);
    const thread = access.channel.type === 'thread';
    if (!thread) await spendManage(request, reply, MANAGE_BUCKETS.channels, access.guildId);
    // Read before it goes: the answer is the channel as it was.
    const context = await contextOf(access.guildId);
    const before = thread
      ? toApiThread(threadOf(access.channel), { rateLimitPerUser: access.parent?.rateLimitPerUser })
      : await apiChannel(context, access.channel);
    await deleteChannelAs(botActor(request), id, botContext(request, reply), {
      reason: reasonOf(request),
    });
    return before;
  });

  /**
   * Reordering channels and moving them between categories (`MANAGE_CHANNELS`, and
   * `MANAGE_ROLES` for those that change category). One without `position` keeps its own;
   * `lock_permissions` removes the channel's own overwrites, so it takes its category's
   * (Klang's inheritance, docs/04): `MANAGE_ROLES` there too.
   */
  app.patch('/guilds/:id/channels', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const items = apiInput(channelPositionsBodySchema, request.body);
    const guildId = BigInt(id);
    const actor = botActor(request);
    const { data } = await requireBotServer(guildId, actor.userId);
    await spendManage(request, reply, MANAGE_BUCKETS.channels, guildId);
    const positions = new Map(data.channels.map((row) => [row.id.toString(), row.position]));
    const unknown = items.find((item) => !positions.has(item.id));
    if (unknown !== undefined) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);

    const reason = reasonOf(request);
    await reorderChannelsAs(
      actor,
      guildId,
      items.map((item) => ({
        id: item.id,
        position: item.position ?? positions.get(item.id) ?? 0,
        ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
      })),
      { reason },
    );
    for (const item of items) {
      if (item.lockPermissions) await replaceOverwritesAs(actor, BigInt(item.id), [], { reason });
    }
    return reply.status(204).send();
  });

  // --- Overwrites ---

  /** Setting one overwrite, in Discord's bits (`MANAGE_ROLES`, nothing the bot doesn't have). */
  app.put('/channels/:channelId/permissions/:targetId', async (request, reply) => {
    const { channelId, targetId } = apiInput(overwriteParams, request.params);
    const body = apiInput(putOverwriteBodySchema, request.body);
    const id = BigInt(channelId);
    const access = await serverChannel(request, id);
    await spendManage(request, reply, MANAGE_BUCKETS.channels, access.guildId);
    const context = await contextOf(access.guildId);
    await setOverwriteAs(
      botActor(request),
      id,
      overwriteInputOf(context, { id: targetId, ...body }),
      { reason: reasonOf(request) },
    );
    return reply.status(204).send();
  });

  /** Removing one: `10009` if the channel has none for that role or member. */
  app.delete('/channels/:channelId/permissions/:targetId', async (request, reply) => {
    const { channelId, targetId } = apiInput(overwriteParams, request.params);
    const id = BigInt(channelId);
    const access = await serverChannel(request, id);
    await spendManage(request, reply, MANAGE_BUCKETS.channels, access.guildId);
    const context = await contextOf(access.guildId);
    // The guild's id is `@everyone`'s overwrite; any other id is a role's or a member's as is.
    const target = roleIdFromApi(context, targetId) ?? targetId;
    const removed = await deleteOverwriteAs(botActor(request), id, BigInt(target), {
      reason: reasonOf(request),
    });
    if (!removed) {
      throw new BotApiResponseError(
        apiError(404, ApiJsonError.UNKNOWN_OVERWRITE, 'Unknown Overwrite'),
      );
    }
    return reply.status(204).send();
  });

  // --- Roles ---

  /** Creating a role, at the bottom (`MANAGE_ROLES`, only permissions the bot has). */
  app.post('/guilds/:id/roles', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const body = apiInput(createRoleBodySchema, request.body);
    const guildId = BigInt(id);
    await spendManage(request, reply, MANAGE_BUCKETS.roles, guildId);
    const role = await createRoleAs(
      botActor(request),
      guildId,
      { ...roleInputOf(body), name: body.name },
      {
        reason: reasonOf(request),
      },
    );
    return toApiRole(await contextOf(guildId), roleSource(role));
  });

  /**
   * Changing a role below the bot's highest (`MANAGE_ROLES`, only permissions it has); never a
   * managed one. `@everyone` by the guild's id: its permissions only.
   */
  app.patch('/guilds/:id/roles/:roleId', async (request, reply) => {
    const { id, roleId } = apiInput(roleParams, request.params);
    const body = apiInput(modifyRoleBodySchema, request.body);
    const guildId = BigInt(id);
    await spendManage(request, reply, MANAGE_BUCKETS.roles, guildId);
    const context = await contextOf(guildId);
    const role = await updateRoleAs(
      botActor(request),
      guildId,
      BigInt(roleIdFromApi(context, roleId) ?? roleId),
      roleInputOf(body),
      { reason: reasonOf(request) },
    );
    return toApiRole(context, roleSource(role));
  });

  app.delete('/guilds/:id/roles/:roleId', async (request, reply) => {
    const { id, roleId } = apiInput(roleParams, request.params);
    const guildId = BigInt(id);
    await spendManage(request, reply, MANAGE_BUCKETS.roles, guildId);
    const context = await contextOf(guildId);
    await deleteRoleAs(
      botActor(request),
      guildId,
      BigInt(roleIdFromApi(context, roleId) ?? roleId),
      {
        reason: reasonOf(request),
      },
    );
    return reply.status(204).send();
  });

  /**
   * Reordering roles: read as the libraries send it (each role's index in the hierarchy, the
   * whole list), only the roles that really move go to the service, with the person's rules.
   * Answers every role, as Discord.
   */
  app.patch('/guilds/:id/roles', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const items = apiInput(rolePositionsBodySchema, request.body);
    const guildId = BigInt(id);
    const actor = botActor(request);
    await requireBotServer(guildId, actor.userId);
    await spendManage(request, reply, MANAGE_BUCKETS.roles, guildId);
    const context = await contextOf(guildId);
    const current = await rolesOf(guildId);
    const changes = rolePositionChanges(
      current.map((role) => ({
        id: role.id.toString(),
        position: role.position,
        isEveryone: role.isEveryone,
      })),
      items.map((item) => ({
        id: roleIdFromApi(context, item.id) ?? item.id,
        position: item.position,
      })),
    );
    if (changes.length > 0) {
      await reorderRolesAs(actor, guildId, changes, { reason: reasonOf(request) });
    }
    return [...(await rolesOf(guildId))]
      .sort((a, b) => a.position - b.position)
      .map((role) => toApiRole(context, roleSource(role)));
  });

  // --- Invites ---

  /** Creating one to a channel (`CREATE_INVITE`): a day by default, as Discord. */
  app.post('/channels/:channelId/invites', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const body = apiInput(createInviteBodySchema, request.body);
    const row = await createInviteAs(
      botActor(request),
      BigInt(channelId),
      body,
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    const invite = toInvite(row);
    const parts = await invitePartsOf(row.guildId, [invite]);
    return toApiInvite(invite, parts(invite));
  });

  /** A channel's live invites, with their metadata (`MANAGE_CHANNELS` there). */
  app.get('/channels/:channelId/invites', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.invites);
    const { guildId, invites } = await listChannelInvitesAs(botActor(request), BigInt(channelId));
    const parts = await invitePartsOf(guildId, invites);
    return invites.map((invite) => toApiInvite(invite, parts(invite)));
  });

  /** The server's live invites, with their metadata (`MANAGE_GUILD`). */
  app.get('/guilds/:id/invites', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.invites);
    const invites = await listGuildInvitesAs(botActor(request), BigInt(id));
    const parts = await invitePartsOf(BigInt(id), invites);
    return invites.map((invite) => toApiInvite(invite, parts(invite)));
  });

  /**
   * Where a code leads, for anyone with it (a server's custom link too), and with `with_counts`
   * how many are in and online. A code that isn't one, or is dead, is `10006`.
   */
  app.get('/invites/:code', async (request, reply) => {
    const { code } = apiInput(inviteParams, request.params);
    const query = apiInput(getInviteQuerySchema, request.query);
    if (!INVITE_CODE_PATTERN.test(code)) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
    const preview = await previewInviteAs(botActor(request), code, botContext(request, reply));
    const invite = await resolveInvite(code);
    if (invite === null) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
    const source = {
      channelId: invite.channelId?.toString() ?? null,
      inviterId: invite.inviterId?.toString() ?? null,
    };
    const parts = await invitePartsOf(invite.guildId, [source]);
    return toApiInvitePreview(
      { code: preview.code, expiresAt: preview.expiresAt },
      {
        ...parts(source),
        ...(query.with_counts
          ? { counts: { members: preview.guild.memberCount, online: preview.guild.onlineCount } }
          : {}),
      },
    );
  });

  // --- The audit log ---

  /**
   * The server's audit log (`VIEW_AUDIT_LOG`), newest first, as Discord's entries: only the
   * actions with a pair in Discord (`AUDIT_ACTION_EVENTS`), filtered in the query so pages stay
   * full; `user_id`, `action_type`, `before`, `after` and `limit` (1-100, 50).
   */
  app.get('/guilds/:id/audit-logs', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const query = apiInput(auditLogQuerySchema, request.query);
    const guildId = BigInt(id);
    await spendRead(request, reply, READ_BUCKETS.auditLog);
    const actions =
      query.action_type === undefined ? MAPPED_AUDIT_ACTIONS : auditActionsFor(query.action_type);
    // An `action_type` Klang never writes gives an empty page (drizzle's `inArray` of nothing is
    // `false`), after the permission like any other.
    const rows = await listAuditLogsAs(botActor(request), guildId, {
      limit: query.limit,
      actions,
      ...(query.before === undefined ? {} : { before: BigInt(query.before) }),
      ...(query.after === undefined ? {} : { after: BigInt(query.after) }),
      ...(query.user_id === undefined ? {} : { actorId: BigInt(query.user_id) }),
      ...(query.action_type === ApiAuditLogEvent.CHANNEL_OVERWRITE_UPDATE
        ? { overwrite: 'set' as const }
        : query.action_type === ApiAuditLogEvent.CHANNEL_OVERWRITE_DELETE
          ? { overwrite: 'removed' as const }
          : {}),
    });

    const roles = await rolesOf(guildId);
    const everyone = roles.find((role) => role.isEveryone);
    const context = {
      guildId: id,
      everyoneRoleId: everyone?.id.toString() ?? id,
      roles: new Map(roles.map((role) => [role.id.toString(), role.name])),
    };
    const entries = rows.flatMap((row) => {
      const entry = toApiAuditLogEntry(context, {
        id: row.id.toString(),
        actorId: row.actorId?.toString() ?? null,
        action: row.action,
        targetId: row.targetId?.toString() ?? null,
        changes: row.changes,
      });
      // Setting and removing an overwrite are one Klang action and two of Discord's.
      if (entry === null) return [];
      if (query.action_type !== undefined && entry.action_type !== query.action_type) return [];
      return [entry];
    });
    // The people the entries name: who did each and who it was done to.
    const users = await publicUsersById(
      rows
        .flatMap((row) => [row.actorId, row.targetId])
        .flatMap((one) => (one === null ? [] : [one])),
    );
    return toApiAuditLog(
      entries,
      [...users.values()].map((user) => toApiUser(user)),
    );
  });

  /** Revoking one: the server's managers or who made it. Answers it, as it was. */
  app.delete('/invites/:code', async (request) => {
    const { code } = apiInput(inviteParams, request.params);
    if (!INVITE_CODE_PATTERN.test(code)) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
    const row = await deleteInviteAs(botActor(request), code, { reason: reasonOf(request) });
    const invite = toInvite(row);
    const parts = await invitePartsOf(row.guildId, [invite]);
    return toApiInvite(invite, parts(invite));
  });
}

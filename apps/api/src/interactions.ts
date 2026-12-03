/**
 * Using a bot's command (Klang 0.0.26, U3 and U4; docs/12, 12.4; docs/04, "Comandos de apps"):
 * the commands a person can use in a channel (`GET /api/v1/channels/:id/commands`) and creating
 * an interaction (`POST /api/v1/interactions`), which goes to the bot through its gateway
 * (`app:{id}:interactions`) or, with an interactions URL, by HTTP (U5, `deliverInteraction`).
 *
 * **Who can use what** is decided by `canUseCommand` (@klang/shared), the same in the list and
 * when using one, from what's already in memory: the person's access to the channel (the access
 * cache), the bot's (the same cache: it's a member like anyone), and the server's command
 * catalogue (command-catalogue.ts). On top of it: the command's `contexts`, `nsfw` (only in
 * age-restricted channels), the bot live and seeing the channel.
 *
 * **The path of an interaction** (docs/01, the interaction's path), with warm caches:
 * the session, the rate limit (Valkey), the person's access, the catalogue and the bot's access
 * (memory), the values checked against the stored command, **one** round trip to Postgres (the
 * person's profile, member and language, plus whatever the options name, all at once), the
 * interaction built once in Discord's shape, and **one** to Valkey: the record, its token and,
 * by gateway, the `PUBLISH`, in one `MULTI`. Message commands add the message's hydration.
 */
import {
  ApiApplicationFlag,
  compatId,
  guildIdContext,
  toApiInteraction,
  type ApiAnyInteraction,
  type ApiInteraction,
  type DmInteractionSource,
  type GuildIdContext,
  type GuildInteractionSource,
  type InteractionChannelSource,
  type InteractionMemberSource,
  type InteractionResolvedSource,
  type RoleSource,
} from '@klang/bot-api';
import { and, channelContextOf, eq, inArray, schema, toThread } from '@klang/db';
import {
  CommandOptionType,
  CommandType,
  ErrorCode,
  getEntitlements,
  INTERACTION_RESPONSE_TIMEOUT_MS,
  INTERACTION_TTL_SECONDS,
  MAX_ROLES_PER_GUILD,
  Permission,
  accountLanguage,
  canUseCommand,
  channelTypeAllowed,
  commandAllowedIn,
  commandFullName,
  computePermissions,
  discordLocaleOf,
  generate,
  has,
  interactionsChannel,
  toChannelCommand,
  validateCommandValues,
  type ChannelCommands,
  type CheckedCommandValues,
  type CommandValueProblem,
  type CreateInteraction,
  type InteractionCreated,
  type Language,
  type PublicUser,
  type StoredCommand,
} from '@klang/shared';
import {
  INTERACTION_DEADLINES_KEY,
  answerDeadlineMember,
  generateInteractionToken,
  hashInteractionToken,
  interactionKey,
  interactionTokenKey,
  type CommandInteractionRecord,
  type InteractionRecord,
} from '@klang/shared/server-only';
import type { APIMessage } from 'discord-api-types/v10';
import type { FastifyBaseLogger } from 'fastify';

import { toBotMessages } from './bot-rest/messages.js';
import {
  commandCatalogue,
  type CatalogueApplication,
  type CommandCatalogue,
} from './command-catalogue.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { deliverByHttp } from './interaction-http.js';
import { hydrate, requireMessage } from './messages.js';
import {
  assertPermission,
  assertVerification,
  channelAccessOrNull,
  missingPermissionError,
  requireConversationAccess,
  type ChannelAccess,
} from './permissions.js';
import { toPublicUser } from './serializers.js';
import { phase } from './timing.js';
import { valkey } from './valkey.js';

// --- Where a command is used ------------------------------------------------------------------

export interface CommandPlace {
  readonly access: ChannelAccess;
  readonly catalogue: CommandCatalogue;
  readonly place: 'guild' | 'bot_dm';
}

/**
 * The person's access to the channel (404 as any conversation route: it doesn't exist, they
 * don't see it, it's a category) and the catalogue of its server, or of the DM's bot. A group has
 * no bots (docs/04): an empty catalogue.
 */
export async function placeOf(channelId: bigint, userId: bigint): Promise<CommandPlace | null> {
  const access = await requireConversationAccess(channelId, userId);
  if (access.guildType === 'server') {
    return {
      access,
      catalogue: await commandCatalogue(access.guildId, { kind: 'server' }),
      place: 'guild',
    };
  }
  const botId = access.dmOtherUserId ?? null;
  if (access.guildType === 'dm' && botId !== null) {
    return {
      access,
      catalogue: await commandCatalogue(access.guildId, { kind: 'dm', botId }),
      place: 'bot_dm',
    };
  }
  return null;
}

/** Age-restricted: the channel's flag, or in a thread its channel's. */
function isNsfw(access: ChannelAccess): boolean {
  return (access.parent ?? access.channel).nsfw;
}

/**
 * Whether the command is for this place, its bot sees the channel, and the person can use it
 * (`canUseCommand`). `botAccess` is the bot's access to the channel (`null`: it doesn't see it).
 */
function usable(
  where: CommandPlace,
  command: StoredCommand,
  botAccess: ChannelAccess | null,
): 'yes' | 'not_here' | 'not_allowed' {
  const { access, catalogue, place } = where;
  if (!commandAllowedIn(command.contexts, place)) return 'not_here';
  if (command.nsfw && (place === 'bot_dm' || !isNsfw(access))) return 'not_here';
  if (botAccess === null || !has(botAccess.permissions, Permission.VIEW_CHANNEL)) return 'not_here';
  const allowed = canUseCommand({
    place,
    applicationId: command.applicationId,
    commandId: command.id,
    defaultMemberPermissions: command.defaultMemberPermissions,
    guildId: catalogue.guildId,
    everyoneRoleId: catalogue.everyoneRoleId,
    // In a thread, its channel's entries (Discord: a channel's permissions reach its threads).
    channelId: (access.parent ?? access.channel).id.toString(),
    userId: access.member.userId,
    roleIds: access.member.roles.map((role) => role.id),
    permissions: access.permissions,
    entries: catalogue.entries.get(command.applicationId) ?? [],
  });
  return allowed ? 'yes' : 'not_allowed';
}

/** The bots' access to the channel, each from the access cache (one query each, at once, if cold). */
async function botAccesses(
  channelId: bigint,
  applications: Iterable<string>,
): Promise<Map<string, ChannelAccess | null>> {
  const ids = [...applications];
  const accesses = await Promise.all(ids.map((id) => channelAccessOrNull(channelId, BigInt(id))));
  return new Map(ids.map((id, i) => [id, accesses[i] ?? null]));
}

// --- GET /api/v1/channels/:id/commands --------------------------------------------------------

/**
 * The commands this person can use in this channel, every type, localized to their language
 * (`toChannelCommand`), and each application once. Empty where there are no bots.
 */
export async function channelCommands(
  channelId: bigint,
  userId: bigint,
  language: Language,
): Promise<ChannelCommands> {
  const where = await placeOf(channelId, userId);
  if (where === null || where.catalogue.commands.length === 0) {
    return { applications: [], commands: [] };
  }
  // Without the permission there's nothing to show (and nothing to ask the bots' access for).
  if (!has(where.access.permissions, Permission.USE_APPLICATION_COMMANDS)) {
    return { applications: [], commands: [] };
  }
  const bots = await botAccesses(channelId, where.catalogue.applications.keys());
  const commands = where.catalogue.commands.filter(
    (command) => usable(where, command, bots.get(command.applicationId) ?? null) === 'yes',
  );
  const used = new Set(commands.map((command) => command.applicationId));
  const applications = [...where.catalogue.applications.values()]
    .filter((application) => used.has(application.id))
    .map((application) => ({
      id: application.id,
      name: application.name,
      iconUrl: application.iconUrl,
    }));
  return {
    applications,
    commands: commands.map((command) => toChannelCommand(command, language)),
  };
}

// --- POST /api/v1/interactions ---------------------------------------------------------------

function invalidValues(problem: CommandValueProblem): ApiError {
  return new ApiError(ErrorCode.INVALID_COMMAND_VALUES, 400, { problem });
}

function unknownReference(path: string[]): ApiError {
  return invalidValues({ code: 'unknown_reference', path });
}

/** The person who used it, their member and their language: one query. */
async function invokerOf(userId: bigint, guildId: bigint) {
  const [row] = await db
    .select({
      user: schema.users,
      locale: schema.userSettings.locale,
      nickname: schema.guildMembers.nickname,
      joinedAt: schema.guildMembers.joinedAt,
      communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil,
    })
    .from(schema.users)
    .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
    .leftJoin(
      schema.guildMembers,
      and(
        eq(schema.guildMembers.userId, schema.users.id),
        eq(schema.guildMembers.guildId, guildId),
      ),
    )
    .where(eq(schema.users.id, userId))
    .limit(1);
  // The session found them a moment ago: without the row it's ours to fail.
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return row;
}

type UserRow = typeof schema.users.$inferSelect;
type MemberRow = typeof schema.guildMembers.$inferSelect;

export interface Resolved {
  readonly invoker: Awaited<ReturnType<typeof invokerOf>>;
  /** The people named (option values or the target) who are there: in the server, or in the DM. */
  readonly users: Map<string, { user: UserRow; member: MemberRow | null; roleIds: string[] }>;
  /** The server's roles (only if something needed them). */
  readonly roles: Map<string, typeof schema.roles.$inferSelect>;
  readonly channels: Map<string, ChannelAccess>;
  readonly ownerId: string | null;
  readonly channelContext: Awaited<ReturnType<typeof channelContextOf>> | null;
  readonly message: APIMessage | null;
}

/** The people, roles and channels an interaction names, to look up at once (`resolveAll`). */
export interface ReferenceIds {
  readonly users: Set<string>;
  readonly roles: Set<string>;
  readonly channels: Set<string>;
}

/** The references of a command's checked values (and a user command's target). */
function commandReferences(
  values: CheckedCommandValues,
  command: StoredCommand,
  targetId: string | null,
): ReferenceIds {
  const ids: ReferenceIds = { users: new Set(), roles: new Set(), channels: new Set() };
  for (const reference of values.references) {
    if (reference.type === CommandOptionType.USER) ids.users.add(reference.id);
    if (reference.type === CommandOptionType.ROLE) ids.roles.add(reference.id);
    if (reference.type === CommandOptionType.CHANNEL) ids.channels.add(reference.id);
    if (reference.type === CommandOptionType.MENTIONABLE) {
      ids.users.add(reference.id);
      ids.roles.add(reference.id);
    }
  }
  if (command.type === CommandType.USER && targetId !== null) ids.users.add(targetId);
  return ids;
}

/**
 * Everything the interaction carries besides what was used, **at once**: the person (always),
 * and the people, roles and channels it names (only if it names any), plus a message (a message
 * command's target). The channels go through the access cache with the person's own permissions:
 * a channel they don't see can't be named. Also for components and modals (0.0.27,
 * component-interactions.ts).
 */
export async function resolveAll(input: {
  readonly where: CommandPlace;
  readonly userId: bigint;
  readonly references: ReferenceIds;
  readonly message?: Promise<APIMessage | null> | undefined;
}): Promise<Resolved> {
  const { where } = input;
  const { access } = where;
  const guildId = access.guildId;
  const inServer = where.place === 'guild';

  const userIds = new Set(input.references.users);
  const roleIds = new Set(input.references.roles);
  const channelIds = new Set(input.references.channels);
  // In the DM with the bot only the two of them can be named.
  if (!inServer) {
    const inDm = new Set([input.userId.toString(), access.dmOtherUserId?.toString() ?? '']);
    for (const id of userIds) if (!inDm.has(id)) userIds.delete(id);
    roleIds.clear();
  }
  const ids = [...userIds].map(BigInt);
  const needsRoles = inServer && (roleIds.size > 0 || ids.length > 0);

  const [invoker, userRows, memberRoles, roleRows, guildRow, channelContext, channels, message] =
    await Promise.all([
      invokerOf(input.userId, guildId),
      ids.length === 0
        ? Promise.resolve([])
        : db
            .select({ user: schema.users, member: schema.guildMembers })
            .from(schema.users)
            .leftJoin(
              schema.guildMembers,
              and(
                eq(schema.guildMembers.userId, schema.users.id),
                eq(schema.guildMembers.guildId, guildId),
              ),
            )
            .where(inArray(schema.users.id, ids))
            .limit(ids.length),
      !inServer || ids.length === 0
        ? Promise.resolve([])
        : db
            .select({ userId: schema.memberRoles.userId, roleId: schema.memberRoles.roleId })
            .from(schema.memberRoles)
            .where(
              and(eq(schema.memberRoles.guildId, guildId), inArray(schema.memberRoles.userId, ids)),
            )
            .limit(ids.length * MAX_ROLES_PER_GUILD),
      !needsRoles
        ? Promise.resolve([])
        : db
            .select()
            .from(schema.roles)
            .where(eq(schema.roles.guildId, guildId))
            .limit(MAX_ROLES_PER_GUILD),
      !inServer || ids.length === 0
        ? Promise.resolve([])
        : db
            .select({ ownerId: schema.guilds.ownerId })
            .from(schema.guilds)
            .where(eq(schema.guilds.id, guildId))
            .limit(1),
      !inServer || ids.length === 0
        ? Promise.resolve(null)
        : channelContextOf(db, access.channel.id),
      Promise.all(
        [...channelIds].map(
          async (id) => [id, await channelAccessOrNull(BigInt(id), input.userId)] as const,
        ),
      ),
      input.message ?? Promise.resolve(null),
    ]);

  const users = new Map<string, { user: UserRow; member: MemberRow | null; roleIds: string[] }>();
  for (const row of userRows) {
    if (row.user.deletedAt !== null) continue;
    // In a server, only its members: a bot doesn't learn about someone who isn't there.
    if (inServer && row.member === null) continue;
    users.set(row.user.id.toString(), {
      user: row.user,
      member: row.member,
      roleIds: memberRoles
        .filter((assigned) => assigned.userId === row.user.id)
        .map((assigned) => assigned.roleId.toString()),
    });
  }
  const resolvedChannels = new Map<string, ChannelAccess>();
  for (const [id, channel] of channels) {
    if (channel !== null && channel.guildId === guildId) resolvedChannels.set(id, channel);
  }
  return {
    invoker,
    users,
    roles: new Map(roleRows.map((role) => [role.id.toString(), role])),
    channels: resolvedChannels,
    ownerId: guildRow[0]?.ownerId?.toString() ?? null,
    channelContext,
    message,
  };
}

/** The target of a message command, from this channel and as the bot reads it (with its content). */
async function targetMessage(
  messageId: bigint,
  where: CommandPlace,
  userId: bigint,
  application: CatalogueApplication,
): Promise<APIMessage | null> {
  let row;
  try {
    row = await requireMessage(messageId, where.access.channel.id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  const [message] = await hydrate([row], userId);
  if (message === undefined) return null;
  // The target's content goes to the bot whatever its intents: the person chose to send it.
  const [converted] = await toBotMessages(
    {
      botId: BigInt(application.id),
      flags: ApiApplicationFlag.GATEWAY_MESSAGE_CONTENT,
      channelId: where.access.channel.id,
      private: where.place === 'bot_dm',
    },
    [message],
  );
  return converted ?? null;
}

/** Each reference named is there and fits its option; otherwise `unknown_reference`. */
function checkReferences(
  values: CheckedCommandValues,
  resolved: Resolved,
): { users: Set<string>; roles: Set<string>; channels: Set<string> } {
  const used = { users: new Set<string>(), roles: new Set<string>(), channels: new Set<string>() };
  for (const reference of values.references) {
    const { id, type, path } = reference;
    if (type === CommandOptionType.USER) {
      if (!resolved.users.has(id)) throw unknownReference(path);
      used.users.add(id);
    } else if (type === CommandOptionType.ROLE) {
      if (!resolved.roles.has(id)) throw unknownReference(path);
      used.roles.add(id);
    } else if (type === CommandOptionType.MENTIONABLE) {
      if (resolved.users.has(id)) used.users.add(id);
      else if (resolved.roles.has(id)) used.roles.add(id);
      else throw unknownReference(path);
    } else if (type === CommandOptionType.CHANNEL) {
      const channel = resolved.channels.get(id);
      const kind = channel?.channel.type;
      if (
        channel === undefined ||
        (kind !== 'text' && kind !== 'voice' && kind !== 'category' && kind !== 'thread') ||
        !channelTypeAllowed(reference.option, kind)
      ) {
        throw unknownReference(path);
      }
      used.channels.add(id);
    }
  }
  return used;
}

export function roleSourceOf(row: typeof schema.roles.$inferSelect): RoleSource {
  return {
    id: row.id.toString(),
    name: row.name,
    color: row.color,
    permissions: row.permissions.toString(),
    position: row.position,
    hoist: row.hoist,
    mentionable: row.mentionable,
    isEveryone: row.isEveryone,
    compatPermissions: row.compatPermissions,
    applicationId: row.applicationId?.toString() ?? null,
  };
}

export function channelSourceOf(access: ChannelAccess): InteractionChannelSource {
  const row = access.channel;
  const type = row.type;
  return {
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    type,
    name: row.name,
    parentId: row.parentId?.toString() ?? null,
    topic: row.topic,
    position: row.position,
    nsfw: row.nsfw,
    lastMessageId: row.lastMessageId?.toString() ?? null,
    // In a thread its channel's slowmode counts (docs/04).
    rateLimitPerUser: (access.parent ?? row).rateLimitPerUser,
    permissions: access.permissions,
    ...(type === 'thread' ? { thread: toThread(row) } : {}),
  };
}

export interface CreatedInteraction extends InteractionCreated {
  /** Whether a bot gateway was listening (gateway delivery), for the logs and the tests. */
  readonly delivered: boolean;
}

/**
 * Creates an interaction and delivers it (docs/12, 12.4). Errors the web gets:
 * - `404 UNKNOWN_CHANNEL` (5002): the channel, as any conversation route;
 * - `404 UNKNOWN_COMMAND` (5082): the command isn't there, its bot isn't live or doesn't see
 *   the channel, or it isn't for this place (`contexts`, `nsfw`);
 * - `409 COMMAND_OUTDATED` (2111): its `version` changed: ask for the list again;
 * - `403 MISSING_PERMISSIONS` (4001), `MEMBER_TIMED_OUT` (4010), a closed DM's reason (4002,
 *   4003, 4009) or `VERIFICATION_REQUIRED` (4060): they can't use it;
 * - `400 INVALID_COMMAND_VALUES` (2110), with `details.problem` (`{ code, path }`).
 */
export async function createInteraction(input: {
  readonly body: CreateInteraction;
  readonly userId: bigint;
  readonly acceptLanguage: string | null;
  readonly log: FastifyBaseLogger;
}): Promise<CreatedInteraction> {
  const started = performance.now();
  const { body, userId } = input;
  const channelId = BigInt(body.channelId);

  const where = await phase('permissions', () => placeOf(channelId, userId));
  if (where === null) throw new ApiError(ErrorCode.UNKNOWN_COMMAND, 404);
  const { access, catalogue } = where;
  const command = catalogue.byId.get(body.commandId);
  const application =
    command === undefined ? undefined : catalogue.applications.get(command.applicationId);
  if (command === undefined || application === undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_COMMAND, 404);
  }
  if (command.version !== body.commandVersion) {
    throw new ApiError(ErrorCode.COMMAND_OUTDATED, 409, {
      commandId: command.id,
      version: command.version,
    });
  }
  // Their own reason first (a closed DM, a timeout, the permission), as writing does.
  assertPermission(access, Permission.USE_APPLICATION_COMMANDS);
  // A command is a way of writing: the server's verification level applies (docs/04).
  assertVerification(access);

  const botAccess = await channelAccessOrNull(channelId, BigInt(application.id));
  const verdict = usable(where, command, botAccess);
  if (verdict === 'not_here') throw new ApiError(ErrorCode.UNKNOWN_COMMAND, 404);
  if (verdict === 'not_allowed') throw missingPermissionError(access.member);

  const checked = validateCommandValues(
    command,
    { options: body.options, targetId: body.kind === 'command' ? body.targetId : undefined },
    body.kind,
  );
  if (!checked.ok) throw invalidValues(checked.problem);
  const values = checked.values;
  const targetId = body.kind === 'command' ? (body.targetId ?? null) : null;

  const resolved = await phase('resolve', () =>
    resolveAll({
      where,
      userId,
      references: commandReferences(values, command, targetId),
      message:
        command.type === CommandType.MESSAGE && targetId !== null
          ? targetMessage(BigInt(targetId), where, userId, application)
          : undefined,
    }),
  );
  const used = checkReferences(values, resolved);
  if (command.type === CommandType.USER && (targetId === null || !resolved.users.has(targetId))) {
    throw unknownReference([]);
  }
  if (command.type === CommandType.MESSAGE && resolved.message === null) {
    throw unknownReference([]);
  }
  if (targetId !== null && command.type === CommandType.USER) used.users.add(targetId);

  const id = generate();
  const token = generateInteractionToken();
  const now = Date.now();
  const payload = buildInteraction({
    id: id.toString(),
    token,
    type: body.kind === 'autocomplete' ? 4 : 2,
    where,
    command,
    values,
    targetId,
    resolved,
    used,
    botAccess,
    acceptLanguage: input.acceptLanguage,
  });
  const record: CommandInteractionRecord = {
    v: 1,
    id: id.toString(),
    applicationId: application.id,
    type: body.kind === 'autocomplete' ? 4 : 2,
    commandId: command.id,
    commandType: command.type as 1 | 2 | 3,
    commandName: commandFullName(command.name, values.path),
    guildId: access.guildId.toString(),
    guildType: where.place === 'guild' ? 'server' : 'dm',
    channelId: channelId.toString(),
    userId: userId.toString(),
    targetId,
    nonce: body.nonce ?? null,
    tokenHash: hashInteractionToken(token),
    delivery: application.interactionsEndpointUrl === null ? 'gateway' : 'http',
    answered: false,
    originalMessageId: null,
    createdAt: now,
    deadline: now + INTERACTION_RESPONSE_TIMEOUT_MS,
    language: accountLanguage(resolved.invoker.locale, input.acceptLanguage),
  };
  const delivered = await phase('deliver', () =>
    deliverInteraction({ record, payload, application, log: input.log }),
  );
  input.log.debug(
    {
      interactionId: record.id,
      applicationId: record.applicationId,
      type: record.type,
      delivery: record.delivery,
      delivered,
      ms: Math.round((performance.now() - started) * 10) / 10,
    },
    'interaction created',
  );
  return { id: record.id, delivered };
}

function buildInteraction(input: {
  readonly id: string;
  readonly token: string;
  readonly type: 2 | 4;
  readonly where: CommandPlace;
  readonly command: StoredCommand;
  readonly values: CheckedCommandValues;
  readonly targetId: string | null;
  readonly resolved: Resolved;
  readonly used: ReferenceIds;
  readonly botAccess: ChannelAccess | null;
  readonly acceptLanguage: string | null;
}): ApiInteraction {
  const { where, resolved, used } = input;
  return toApiInteraction({
    ...envelopeOf({
      id: input.id,
      token: input.token,
      applicationId: input.command.applicationId,
      where,
      resolved,
      botAccess: input.botAccess,
      acceptLanguage: input.acceptLanguage,
    }),
    type: input.type,
    command: {
      id: input.command.id,
      type: input.command.type,
      name: input.command.name,
      guildId: input.command.guildId,
    },
    options: input.values.options,
    targetId: input.targetId,
    resolved: resolvedSourceOf(where, resolved, used),
  });
}

/** The guild's id context: `@everyone` goes out as the guild's id. */
export function contextOf(where: CommandPlace): GuildIdContext {
  const { catalogue } = where;
  return guildIdContext({
    id: where.access.guildId.toString(),
    roles:
      catalogue.everyoneRoleId === '' ? [] : [{ id: catalogue.everyoneRoleId, isEveryone: true }],
  });
}

/**
 * What `resolved` carries: each person named (with their permissions **in this channel**, in a
 * server), role and channel, and the message, if any. Computed in memory from `resolveAll`.
 */
export function resolvedSourceOf(
  where: CommandPlace,
  resolved: Resolved,
  used: ReferenceIds,
): InteractionResolvedSource {
  const everyone = [...resolved.roles.values()].find((role) => role.isEveryone);

  // Each person named, with their permissions **in this channel**, computed in memory.
  const members: InteractionMemberSource[] = [];
  const users: PublicUser[] = [];
  for (const id of used.users) {
    const entry = resolved.users.get(id);
    if (entry === undefined) continue;
    const publicUser = toPublicUser(entry.user);
    users.push(publicUser);
    if (where.place !== 'guild' || entry.member === null || everyone === undefined) continue;
    const memberRoles = entry.roleIds.flatMap((roleId) => {
      const role = resolved.roles.get(roleId);
      return role === undefined || role.isEveryone
        ? []
        : [{ id: roleId, permissions: role.permissions, position: role.position }];
    });
    const permissions =
      resolved.channelContext === null
        ? 0n
        : computePermissions({
            member: {
              userId: id,
              roles: memberRoles,
              timedOutUntil: entry.member.communicationDisabledUntil?.getTime() ?? null,
            },
            guild: {
              type: 'server',
              ownerId: resolved.ownerId,
              everyoneRole: {
                id: everyone.id.toString(),
                permissions: everyone.permissions,
                position: everyone.position,
              },
            },
            channel: resolved.channelContext,
          });
    members.push({
      user: publicUser,
      roleIds: entry.roleIds,
      nickname: entry.member.nickname,
      joinedAt: entry.member.joinedAt.toISOString(),
      communicationDisabledUntil: entry.member.communicationDisabledUntil?.toISOString() ?? null,
      permissions,
    });
  }
  const roles = [...used.roles].flatMap((id) => {
    const row = resolved.roles.get(id);
    return row === undefined ? [] : [roleSourceOf(row)];
  });
  const channels = [...used.channels].flatMap((id) => {
    const channel = resolved.channels.get(id);
    return channel === undefined ? [] : [channelSourceOf(channel)];
  });
  return {
    users,
    members,
    roles,
    channels,
    messages: resolved.message === null ? [] : [resolved.message],
  };
}

/**
 * Who used it, where, and the bot's permissions there: the fields every interaction carries
 * around its `data` (a server's `member` and `channel`, or the DM's `user` and channel).
 */
export function envelopeOf(input: {
  readonly id: string;
  readonly token: string;
  readonly applicationId: string;
  readonly where: CommandPlace;
  readonly resolved: Pick<Resolved, 'invoker'>;
  readonly botAccess: ChannelAccess | null;
  readonly acceptLanguage: string | null;
}): InteractionEnvelope {
  const { where } = input;
  const { access } = where;
  const invoker = input.resolved.invoker;
  const user = toPublicUser(invoker.user);
  const language = accountLanguage(invoker.locale, input.acceptLanguage);
  const base = {
    id: input.id,
    applicationId: input.applicationId,
    token: input.token,
    user,
    appPermissions: input.botAccess?.permissions ?? 0n,
    locale: discordLocaleOf(language),
    attachmentSizeLimit: getEntitlements().maxUploadBytes,
  };
  if (where.place === 'bot_dm') {
    return {
      ...base,
      place: 'bot_dm',
      channelId: access.channel.id.toString(),
      lastMessageId: access.channel.lastMessageId?.toString() ?? null,
    };
  }
  return {
    ...base,
    place: 'guild',
    context: contextOf(where),
    channel: channelSourceOf(access),
    member: {
      user,
      roleIds: access.member.roles.map((role) => role.id),
      nickname: invoker.nickname,
      joinedAt: (invoker.joinedAt ?? new Date(0)).toISOString(),
      communicationDisabledUntil: invoker.communicationDisabledUntil?.toISOString() ?? null,
      permissions: access.permissions,
    },
  };
}

/** The envelope of an interaction, either place (`envelopeOf`). */
export type InteractionEnvelope =
  | Omit<GuildInteractionSource, 'type' | 'command' | 'options' | 'targetId' | 'resolved'>
  | Omit<DmInteractionSource, 'type' | 'command' | 'options' | 'targetId' | 'resolved'>;

// --- Delivery (U4; U5 extends it) -------------------------------------------------------------

export interface InteractionDelivery {
  /** A command's or an autocomplete's, and from 0.0.27 a component's or a modal's. */
  readonly record: InteractionRecord;
  /** The interaction in Discord's shape, with the token: built once, the same for both ways. */
  readonly payload: ApiAnyInteraction;
  readonly application: CatalogueApplication;
  readonly log: FastifyBaseLogger;
}

/**
 * Stores the interaction (`interaction:{id}` and its token's key, 15 minutes) and sends it to
 * the bot. **The branch point of U5**: an application with an interactions URL
 * (`record.delivery === 'http'`) gets it by a signed `POST` and never through its gateway; one
 * without, through `app:{id}:interactions`, which the bot gateway wraps in `INTERACTION_CREATE`.
 * By gateway it's one round trip: the record, the token and the `PUBLISH` in one `MULTI`, so the
 * bot can't answer before the record exists. Returns whether some bot gateway was listening (a
 * bot that isn't connected loses it, and the person sees the timeout, U6), or, by HTTP, whether
 * the request went out (`deliverByHttp`: it runs after this returns).
 */
export async function deliverInteraction(delivery: InteractionDelivery): Promise<boolean> {
  const { record } = delivery;
  const multi = valkey
    .multi()
    .set(interactionKey(record.id), JSON.stringify(record), 'EX', INTERACTION_TTL_SECONDS)
    .set(interactionTokenKey(record.tokenHash), record.id, 'EX', INTERACTION_TTL_SECONDS);
  // A command, a component or a modal has 3 s to be answered; past them the sweep tells the
  // person (U6, interaction-responses.ts). An autocomplete runs out silently: nothing to sweep.
  if (record.type !== 4) {
    multi.zadd(INTERACTION_DEADLINES_KEY, record.deadline, answerDeadlineMember(record.id));
  }
  if (record.delivery === 'gateway') {
    multi.publish(
      interactionsChannel(record.applicationId),
      `{"d":${JSON.stringify(delivery.payload)}}`,
    );
  }
  const results = await multi.exec();
  for (const [error] of results ?? []) if (error) throw error;
  if (record.delivery === 'gateway') {
    const receivers = Number(results?.at(-1)?.[1] ?? 0);
    if (receivers === 0) {
      delivery.log.debug(
        { applicationId: record.applicationId, botId: compatId(record.applicationId) },
        'interaction: no bot gateway is listening for this application',
      );
    }
    return receivers > 0;
  }
  // By HTTP (U5, interaction-http.ts): the signed `POST`, after the record exists and without
  // making the person wait. The answer comes back in its body, or through the callback.
  return deliverByHttp({
    record,
    payload: delivery.payload,
    url: delivery.application.interactionsEndpointUrl ?? '',
    log: delivery.log,
  });
}

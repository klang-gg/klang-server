/**
 * What `/api/v10` reads to answer, in Klang's terms, before converting it (`@klang/bot-api`).
 * The permission questions go through the same functions as everywhere: a server's view
 * (`loadServers`, `serverViewFor`: what the gateway gives a person), the channel access
 * (permissions.ts) and the message services. Here there's only the reading those don't do: the
 * raw overwrites (with their type and their compat columns), the active threads, users by id,
 * and members.
 */
import type {
  ChannelSource,
  GuildSource,
  InviteParts,
  OverwriteSource,
  RoleSource,
} from '@klang/bot-api';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  loadMemberRecords,
  loadServers,
  lt,
  memberRecordKey,
  schema,
  securityOf,
  serverViewFor,
  toThread,
  type MemberRecord,
  type ServerData,
} from '@klang/db';
import {
  activeThreadCutoff,
  computePermissions,
  ErrorCode,
  MAX_ROLES_PER_GUILD,
  type GuildMember,
  type Message,
  type PublicUser,
  type Server,
  type Thread,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { hydrate } from '../messages.js';
import { toPublicUser } from '../serializers.js';
import { isGuildSuspended } from '../validity.js';

type ChannelRow = typeof schema.channels.$inferSelect;
type RoleRow = typeof schema.roles.$inferSelect;

/** A role row as the converters take it, with the columns only bots read. */
export function roleSource(row: RoleRow): RoleSource {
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

/** A server the bot is in: everything about it and its view, as a person's (no queries more). */
export interface BotServer {
  readonly data: ServerData;
  readonly record: MemberRecord;
  /** What the bot sees and can do there (`serverViewFor`). */
  readonly view: Server;
}

/**
 * A server the bot is a member of, with its view; `UNKNOWN_GUILD` (10004) if it isn't one (a DM
 * or a group isn't a guild for bots), it's suspended or the bot isn't in it.
 */
export async function requireBotServer(guildId: bigint, botId: bigint): Promise<BotServer> {
  const [servers, records] = await Promise.all([
    loadServers(db, [guildId]),
    loadMemberRecords(db, [guildId], [botId]),
  ]);
  const data = servers.get(guildId.toString());
  const record = records.get(memberRecordKey(guildId, botId));
  if (data === undefined || record === undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  }
  const view = serverViewFor(data, botId, record);
  if (view === null) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return { data, record, view };
}

/** A guild as the converters take it, from its data. */
export function guildSource(data: ServerData): GuildSource {
  const { guild } = data;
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
    ...securityOf(guild),
    roles: data.roles.map(roleSource),
    emojis: data.emojis.map((emoji) => ({
      id: emoji.id.toString(),
      name: emoji.name,
      animated: emoji.animated,
    })),
    stickers: (data.stickers ?? []).map((sticker) => ({
      id: sticker.id.toString(),
      name: sticker.name,
      emoji: sticker.emoji,
      animated: sticker.animated,
    })),
  };
}

/** The raw overwrites of some channels, with their type and compat columns, by channel. */
export async function overwritesOf(
  channelIds: readonly bigint[],
): Promise<Map<string, OverwriteSource[]>> {
  const result = new Map<string, OverwriteSource[]>();
  if (channelIds.length === 0) return result;
  const rows = await db
    .select()
    .from(schema.channelOverwrites)
    .where(inArray(schema.channelOverwrites.channelId, [...channelIds]))
    // One per role and per person at most; the role cap covers any reasonable server.
    .limit(channelIds.length * MAX_ROLES_PER_GUILD);
  for (const row of rows) {
    const key = row.channelId.toString();
    const list = result.get(key) ?? [];
    list.push({
      id: row.targetId.toString(),
      type: row.targetType,
      allow: row.allow,
      deny: row.deny,
      compatAllow: row.compatAllow,
      compatDeny: row.compatDeny,
    });
    result.set(key, list);
  }
  return result;
}

/** A server channel row as the converters take it, with its overwrites and its category's. */
export function channelSource(
  row: ChannelRow,
  overwrites: ReadonlyMap<string, readonly OverwriteSource[]>,
): ChannelSource {
  if (row.type === 'thread') throw new Error('A thread is converted with toApiThread.');
  return {
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    type: row.type,
    name: row.name,
    topic: row.topic,
    position: row.position,
    parentId: row.parentId?.toString() ?? null,
    lastMessageId: row.lastMessageId?.toString() ?? null,
    userLimit: row.type === 'voice' ? row.userLimit : null,
    rateLimitPerUser: row.rateLimitPerUser,
    // Age-restricted: bots that gate adult commands read it (it went out as `false` before).
    nsfw: row.nsfw,
    overwrites: overwrites.get(row.id.toString()) ?? [],
    categoryOverwrites:
      row.parentId === null ? null : (overwrites.get(row.parentId.toString()) ?? []),
  };
}

/** How many active threads `GET /guilds/{id}/channels` gives at most. */
const ACTIVE_THREADS_LIMIT = 500;

/**
 * The active threads (7 days, docs/02) of some channels, the latest activity first, by
 * `channels_threads_idx (parent_id, last_message_id DESC)`.
 */
export async function activeThreadsIn(parentIds: readonly bigint[]): Promise<ChannelRow[]> {
  if (parentIds.length === 0) return [];
  const c = schema.channels;
  return db
    .select()
    .from(c)
    .where(
      and(
        eq(c.type, 'thread'),
        inArray(c.parentId, [...parentIds]),
        gte(c.lastMessageId, activeThreadCutoff()),
      ),
    )
    .orderBy(desc(c.lastMessageId))
    .limit(ACTIVE_THREADS_LIMIT);
}

export function threadOf(row: ChannelRow): Thread {
  return toThread(row);
}

/** `@everyone`'s id in a server, for the converters (`GuildIdContext`). */
export async function everyoneRoleIdOf(guildId: bigint): Promise<string> {
  const [row] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(and(eq(schema.roles.guildId, guildId), eq(schema.roles.isEveryone, true)))
    .limit(1);
  return row?.id.toString() ?? guildId.toString();
}

/** Users by id, public view (never their email nor an invisible status). */
export async function publicUsersById(ids: readonly bigint[]): Promise<Map<string, PublicUser>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.users)
    .where(inArray(schema.users.id, unique))
    .limit(unique.length);
  return new Map(rows.map((row) => [row.id.toString(), toPublicUser(row)]));
}

/**
 * Whether the bot may look someone up (`GET /users/{id}`): itself, or someone it shares a
 * server or a DM with (docs/12, 1.4: a bot only sees where it's installed). One query, by
 * `guild_members`' primary key and its `(user_id)` index.
 */
export async function botKnowsUser(botId: bigint, userId: bigint): Promise<boolean> {
  if (botId === userId) return true;
  const ofBot = db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, botId));
  const [row] = await db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.userId, userId), inArray(schema.guildMembers.guildId, ofBot)))
    .limit(1);
  return row !== undefined;
}

/**
 * The servers the bot is in (`GET /users/@me/guilds`), by id with a cursor, as Discord: up to
 * `limit`, after `after` or before `before`, in ascending order. With its permissions in each
 * (the server's, without a channel), from its roles; never a suspended one.
 */
export async function botServers(
  botId: bigint,
  page: { readonly before?: bigint; readonly after?: bigint; readonly limit: number },
): Promise<{ guild: typeof schema.guilds.$inferSelect; permissions: bigint }[]> {
  const g = schema.guilds;
  const m = schema.guildMembers;
  const cursor =
    page.after !== undefined
      ? gt(m.guildId, page.after)
      : page.before !== undefined
        ? lt(m.guildId, page.before)
        : undefined;
  const rows = await db
    .select({ guild: g, member: m })
    .from(m)
    .innerJoin(g, eq(g.id, m.guildId))
    .where(and(eq(m.userId, botId), eq(g.type, 'server'), cursor))
    .orderBy(
      page.before !== undefined && page.after === undefined ? desc(m.guildId) : asc(m.guildId),
    )
    .limit(page.limit);
  rows.sort((a, b) => (a.guild.id < b.guild.id ? -1 : 1));
  const live: typeof rows = [];
  for (const row of rows) if (!(await isGuildSuspended(row.guild.id))) live.push(row);
  if (live.length === 0) return [];

  const ids = live.map((row) => row.guild.id);
  const [roles, assigned] = await Promise.all([
    db
      .select()
      .from(schema.roles)
      .where(inArray(schema.roles.guildId, ids))
      .limit(ids.length * MAX_ROLES_PER_GUILD),
    db
      .select({ guildId: schema.memberRoles.guildId, roleId: schema.memberRoles.roleId })
      .from(schema.memberRoles)
      .where(and(eq(schema.memberRoles.userId, botId), inArray(schema.memberRoles.guildId, ids)))
      .limit(ids.length * MAX_ROLES_PER_GUILD),
  ]);
  return live.flatMap(({ guild, member }) => {
    const everyone = roles.find((role) => role.guildId === guild.id && role.isEveryone);
    if (everyone === undefined) return [];
    const own = new Set(
      assigned.filter((row) => row.guildId === guild.id).map((row) => row.roleId),
    );
    const toRole = (row: RoleRow) => ({
      id: row.id.toString(),
      permissions: row.permissions,
      position: row.position,
    });
    const permissions = computePermissions({
      member: {
        userId: botId.toString(),
        roles: roles.filter((role) => role.guildId === guild.id && own.has(role.id)).map(toRole),
        timedOutUntil: member.communicationDisabledUntil?.getTime() ?? null,
      },
      guild: {
        type: 'server',
        ownerId: guild.ownerId?.toString() ?? null,
        everyoneRole: toRole(everyone),
      },
    });
    return [{ guild, permissions }];
  });
}

/** Members of a server with their user and roles: by `after` (a user id), ascending. */
export async function membersOf(
  guildId: bigint,
  page: { readonly after?: bigint; readonly limit: number },
): Promise<GuildMember[]> {
  const m = schema.guildMembers;
  const rows = await db
    .select({ member: m, user: schema.users })
    .from(m)
    .innerJoin(schema.users, eq(schema.users.id, m.userId))
    .where(
      and(eq(m.guildId, guildId), page.after === undefined ? undefined : gt(m.userId, page.after)),
    )
    .orderBy(asc(m.userId))
    .limit(page.limit);
  if (rows.length === 0) return [];
  const roles = await db
    .select({ userId: schema.memberRoles.userId, roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(
      and(
        eq(schema.memberRoles.guildId, guildId),
        inArray(
          schema.memberRoles.userId,
          rows.map((row) => row.user.id),
        ),
      ),
    )
    .limit(rows.length * MAX_ROLES_PER_GUILD);
  return rows.map(({ member, user }) => ({
    guildId: guildId.toString(),
    user: toPublicUser(user),
    roleIds: roles.filter((role) => role.userId === user.id).map((role) => role.roleId.toString()),
    nickname: member.nickname,
    joinedAt: member.joinedAt.toISOString(),
    communicationDisabledUntil: member.communicationDisabledUntil?.toISOString() ?? null,
  }));
}

/**
 * The messages some replies answer that aren't already at hand, as the bot sees them, by
 * their primary key (one query, plus the usual hydration).
 */
export async function repliedMessages(
  channelId: bigint,
  messages: readonly Message[],
  viewerId: bigint,
): Promise<Map<string, Message>> {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const missing = [
    ...new Set(
      messages.flatMap((message) =>
        message.type === 'reply' && message.replyToId !== null && !byId.has(message.replyToId)
          ? [BigInt(message.replyToId)]
          : [],
      ),
    ),
  ];
  if (missing.length > 0) {
    const rows = await db
      .select()
      .from(schema.messages)
      .where(and(inArray(schema.messages.id, missing), eq(schema.messages.channelId, channelId)))
      .limit(missing.length);
    for (const message of await hydrate(rows, viewerId)) byId.set(message.id, message);
  }
  return byId;
}

/** Whether a message of this channel exists (a reply with `fail_if_not_exists: false`). */
export async function messageExists(channelId: bigint, messageId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(and(eq(schema.messages.id, messageId), eq(schema.messages.channelId, channelId)))
    .limit(1);
  return row !== undefined;
}

/**
 * What some invites of one server lead to, for the converters (`InviteParts`): the server, the
 * channels and who made them. One query each, by primary key.
 */
export async function invitePartsOf(
  guildId: bigint,
  invites: readonly { readonly channelId: string | null; readonly inviterId: string | null }[],
): Promise<(invite: { channelId: string | null; inviterId: string | null }) => InviteParts> {
  const channelIds = [
    ...new Set(invites.flatMap((invite) => (invite.channelId === null ? [] : [invite.channelId]))),
  ].map((id) => BigInt(id));
  const inviterIds = invites.flatMap((invite) =>
    invite.inviterId === null ? [] : [BigInt(invite.inviterId)],
  );
  const [[guild], channels, users] = await Promise.all([
    db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId)).limit(1),
    channelIds.length === 0
      ? Promise.resolve([])
      : db
          .select({
            id: schema.channels.id,
            name: schema.channels.name,
            type: schema.channels.type,
          })
          .from(schema.channels)
          .where(inArray(schema.channels.id, channelIds))
          .limit(channelIds.length),
    publicUsersById(inviterIds),
  ]);
  if (guild === undefined) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  const byId = new Map(channels.map((channel) => [channel.id.toString(), channel]));
  const meta = {
    id: guild.id.toString(),
    name: guild.name ?? '',
    iconUrl: guild.iconUrl,
    bannerUrl: guild.bannerUrl,
    verificationLevel: securityOf(guild).verificationLevel,
  };
  return (invite) => {
    const channel = invite.channelId === null ? undefined : byId.get(invite.channelId);
    return {
      guild: meta,
      channel:
        channel === undefined || channel.type === 'thread'
          ? null
          : { id: channel.id.toString(), name: channel.name, type: channel.type },
      inviter: invite.inviterId === null ? null : (users.get(invite.inviterId) ?? null),
    };
  };
}

/** Which of these threads someone follows, and since when: by `thread_members_user_id_idx`. */
export async function threadFollowsOf(
  userId: bigint,
  threadIds: readonly bigint[],
): Promise<{ threadId: bigint; userId: bigint; createdAt: Date }[]> {
  if (threadIds.length === 0) return [];
  return db
    .select({
      threadId: schema.threadMembers.threadId,
      userId: schema.threadMembers.userId,
      createdAt: schema.threadMembers.createdAt,
    })
    .from(schema.threadMembers)
    .where(
      and(
        eq(schema.threadMembers.userId, userId),
        inArray(schema.threadMembers.threadId, [...threadIds]),
      ),
    )
    .limit(threadIds.length);
}

/** Who follows a thread, by user id (its primary key `(thread_id, user_id)`). */
export async function threadFollowersOf(
  threadId: bigint,
  page: { readonly after?: bigint | undefined; readonly limit: number; readonly userId?: bigint },
): Promise<{ threadId: bigint; userId: bigint; createdAt: Date }[]> {
  const t = schema.threadMembers;
  return db
    .select({ threadId: t.threadId, userId: t.userId, createdAt: t.createdAt })
    .from(t)
    .where(
      and(
        eq(t.threadId, threadId),
        page.after === undefined ? undefined : gt(t.userId, page.after),
        page.userId === undefined ? undefined : eq(t.userId, page.userId),
      ),
    )
    .orderBy(asc(t.userId))
    .limit(page.limit);
}

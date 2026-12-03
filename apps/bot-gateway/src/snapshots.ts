/**
 * What a bot knows of one of its servers, in Discord's shape, and the **view diff** (docs/03,
 * the bot gateway; docs/12, 12.3).
 *
 * The people's gateway sends the whole `GUILD_CREATE` again after each change of structure or
 * permissions. Bots expect loose events instead (discord.js drops a `MESSAGE_CREATE` from a
 * channel it doesn't have cached), so the bot gateway keeps the last snapshot of each server per
 * session and, when the view is rebuilt, compares and emits `CHANNEL_*`, `GUILD_ROLE_*`,
 * `GUILD_UPDATE`, and (0.0.27) `GUILD_EMOJIS_UPDATE` and `GUILD_STICKERS_UPDATE`.
 *
 * Pure: the view (`serverViewFor`, @klang/db) and the data it was made from (`ServerData`, with
 * the raw overwrites) come from outside.
 */
import {
  ApiChannelType,
  guildIdContext,
  toApiChannel,
  toApiGuild,
  toApiGuildRoleDeleteEvent,
  toApiGuildRoleEvent,
  toApiRole,
  type ApiGuildChannel,
  type ChannelSource,
  type GuildSource,
  type RoleSource,
} from '@klang/bot-api';
import type { ServerData } from '@klang/db';
import { rawOverwritesOf } from '@klang/gateway-core';
import type { Server, ServerChannel } from '@klang/shared';
import type { APIGuild, APIRole } from 'discord-api-types/v10';

interface Entry<T> {
  readonly data: T;
  /** What's compared: the object without what changes on its own (the last message). */
  readonly key: string;
}

export interface GuildSnapshot {
  readonly guildId: string;
  /** The guild as `GUILD_UPDATE` sends it (with roles, emojis and stickers). */
  readonly guild: APIGuild;
  /**
   * `guild` without what changes apart: the roles, the member count, and the emojis and stickers
   * (they have their own events, as in Discord; 0.0.27, U12).
   */
  readonly guildKey: string;
  readonly emojisKey: string;
  readonly stickersKey: string;
  readonly channels: ReadonlyMap<string, Entry<ApiGuildChannel>>;
  readonly roles: ReadonlyMap<string, Entry<APIRole>>;
}

/** A server view and its data as `GuildSource` (the roles with their `compat_permissions`). */
export function guildSourceOf(view: Server, data: ServerData): GuildSource {
  const compat = new Map(data.roles.map((row) => [row.id.toString(), row.compatPermissions]));
  const roles: RoleSource[] = view.roles.map((role) => ({
    ...role,
    compatPermissions: compat.get(role.id) ?? null,
  }));
  return {
    id: view.id,
    name: view.name,
    iconUrl: view.iconUrl,
    bannerUrl: view.bannerUrl,
    ownerId: view.ownerId,
    systemChannelId: view.systemChannelId,
    welcomeMessages: view.welcomeMessages,
    memberCount: view.memberCount,
    tier: view.tier,
    verificationLevel: view.verificationLevel,
    raidAlerts: view.raidAlerts,
    joinsPause: view.joinsPause,
    roles,
    emojis: view.emojis,
    stickers: view.stickers,
  };
}

/** A channel the bot sees, with its raw overwrites (and its category's) from the data. */
export function channelSourceOf(channel: ServerChannel, data: ServerData): ChannelSource {
  const { overwrites, categoryOverwrites } = rawOverwritesOf(data, channel.id);
  // The people's view doesn't carry `nsfw`: the row does (it went out as `false` before).
  const row = data.channels.find((candidate) => candidate.id.toString() === channel.id);
  return {
    nsfw: row?.nsfw === true,
    id: channel.id,
    guildId: channel.guildId,
    type: channel.type,
    name: channel.name,
    topic: channel.topic,
    position: channel.position,
    parentId: channel.parentId,
    lastMessageId: channel.lastMessageId,
    userLimit: channel.userLimit,
    rateLimitPerUser: channel.rateLimitPerUser,
    overwrites,
    categoryOverwrites,
  };
}

function channelKey(channel: ApiGuildChannel): string {
  const { last_message_id: _last, ...rest } = channel as ApiGuildChannel & {
    last_message_id?: unknown;
  };
  return JSON.stringify(rest);
}

function guildKeyOf(guild: APIGuild): string {
  const {
    roles: _roles,
    approximate_member_count: _count,
    emojis: _emojis,
    stickers: _stickers,
    ...rest
  } = guild;
  return JSON.stringify(rest);
}

/** The bot's snapshot of a server: its view (the channels it sees) in Discord's shape. */
export function snapshotOf(
  view: Server,
  data: ServerData,
  now: number = Date.now(),
): GuildSnapshot {
  const source = guildSourceOf(view, data);
  const context = guildIdContext(source);
  const guild = toApiGuild(source, now);
  const channels = new Map<string, Entry<ApiGuildChannel>>();
  for (const channel of view.channels) {
    const converted = toApiChannel(context, channelSourceOf(channel, data));
    channels.set(channel.id, { data: converted, key: channelKey(converted) });
  }
  const roles = new Map<string, Entry<APIRole>>();
  for (const role of source.roles) {
    const converted = toApiRole(context, role);
    roles.set(role.id, { data: converted, key: JSON.stringify(converted) });
  }
  return {
    guildId: view.id,
    guild,
    guildKey: guildKeyOf(guild),
    emojisKey: JSON.stringify(guild.emojis),
    stickersKey: JSON.stringify(guild.stickers ?? []),
    channels,
    roles,
  };
}

/** A dispatch the diff produces: its name and its data, already in Discord's shape. */
export interface DiffEvent {
  readonly t: string;
  readonly d: unknown;
}

/** Categories first: a channel created in a new category needs it to exist. */
function categoriesFirst(
  entries: readonly Entry<ApiGuildChannel>[],
): readonly Entry<ApiGuildChannel>[] {
  const rank = (entry: Entry<ApiGuildChannel>): number => {
    const type: number = entry.data.type;
    return type === ApiChannelType.GUILD_CATEGORY ? 0 : 1;
  };
  return [...entries].sort((a, b) => rank(a) - rank(b));
}

/**
 * What changed between two snapshots of the same server, as the events a bot expects, in an
 * order its cache can follow: new and changed roles (the overwrites name them), new channels
 * (categories first), changed ones, deleted ones (categories last), deleted roles, and the
 * guild itself.
 */
export function diffSnapshots(before: GuildSnapshot, after: GuildSnapshot): DiffEvent[] {
  const events: DiffEvent[] = [];
  const context = {
    guildId: after.guildId,
    everyoneRoleId:
      [...after.roles.entries()].find(([, role]) => role.data.id === after.guild.id)?.[0] ??
      after.guildId,
  };

  for (const [id, role] of after.roles) {
    const previous = before.roles.get(id);
    if (previous === undefined) {
      events.push({ t: 'GUILD_ROLE_CREATE', d: toApiGuildRoleEvent(after.guildId, role.data) });
    } else if (previous.key !== role.key) {
      events.push({ t: 'GUILD_ROLE_UPDATE', d: toApiGuildRoleEvent(after.guildId, role.data) });
    }
  }

  const created = [...after.channels].filter(([id]) => !before.channels.has(id));
  for (const channel of categoriesFirst(created.map(([, entry]) => entry))) {
    events.push({ t: 'CHANNEL_CREATE', d: channel.data });
  }
  for (const [id, channel] of after.channels) {
    const previous = before.channels.get(id);
    if (previous !== undefined && previous.key !== channel.key) {
      events.push({ t: 'CHANNEL_UPDATE', d: channel.data });
    }
  }
  const deleted = [...before.channels].filter(([id]) => !after.channels.has(id));
  for (const channel of [...categoriesFirst(deleted.map(([, entry]) => entry))].reverse()) {
    events.push({ t: 'CHANNEL_DELETE', d: channel.data });
  }

  for (const id of before.roles.keys()) {
    if (!after.roles.has(id)) {
      events.push({ t: 'GUILD_ROLE_DELETE', d: toApiGuildRoleDeleteEvent(context, id) });
    }
  }

  if (before.guildKey !== after.guildKey) events.push({ t: 'GUILD_UPDATE', d: after.guild });
  // The whole list each, as Discord sends them (its intent is `GUILD_EXPRESSIONS`).
  if (before.emojisKey !== after.emojisKey) {
    events.push({
      t: 'GUILD_EMOJIS_UPDATE',
      d: { guild_id: after.guild.id, emojis: after.guild.emojis },
    });
  }
  if (before.stickersKey !== after.stickersKey) {
    events.push({
      t: 'GUILD_STICKERS_UPDATE',
      d: { guild_id: after.guild.id, stickers: after.guild.stickers ?? [] },
    });
  }
  return events;
}

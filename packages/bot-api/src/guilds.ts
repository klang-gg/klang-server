/**
 * Servers, roles, channels, threads, emojis, stickers and invites in the bots' shape (docs/12,
 * 11.2). What Discord has and Klang doesn't goes out with its neutral value (`features` only with
 * what's true, `afk_channel_id: null`…), and every list a strict library expects is present.
 */
import {
  type GuildRole,
  type Invite,
  isThreadActive,
  type ServerEmoji,
  type ServerMeta,
  type ServerSticker,
  type Thread,
  THREAD_ACTIVE_MS,
  timestampOf,
} from '@klang/shared';
import type {
  APIChannel,
  APIEmoji,
  APIExtendedInvite,
  APIInvite,
  APIGuild,
  APIGuildCategoryChannel,
  APIGuildMember,
  APIGuildVoiceChannel,
  APIRole,
  APISticker,
  APIStickerItem,
  APITextChannel,
  APIThreadChannel,
  APIUnavailableGuild,
  APIDMChannel,
  APIGroupDMChannel,
  ChannelFlags,
  ChannelType,
  GatewayGuildCreateDispatchData,
  GuildFeature,
  GuildSystemChannelFlags,
  RoleFlags,
} from 'discord-api-types/v10';

import { imageHash } from './cdn.js';
import { compatId, compatIdOrNull, roleIdToApi, type GuildIdContext } from './ids.js';
import {
  flattenOverwrites,
  fromDiscordBits,
  permissionString,
  toApiOverwrite,
  toDiscordBits,
  type OverwriteSource,
} from './permissions.js';
import {
  ApiChannelType,
  joinsPausedNow,
  toApiGuildFeatures,
  toApiStickerFormat,
  toApiVerificationLevel,
} from './types.js';
import { deletedApiUser, toApiUser, type UserSource } from './users.js';

// --- Roles --------------------------------------------------------------------------------

/** What a role is made from: Klang's, with the columns only bots read (docs/02, migration 0071). */
export type RoleSource = Pick<
  GuildRole,
  'id' | 'name' | 'color' | 'permissions' | 'position' | 'hoist' | 'mentionable' | 'isEveryone'
> & {
  /** `roles.compat_permissions`: Discord bits without a pair a bot wrote, or `null`. */
  readonly compatPermissions?: string | bigint | null | undefined;
  /** `roles.application_id`: set on a bot's managed role. */
  readonly applicationId?: string | null | undefined;
};

/** The ids a guild's converters need, from the guild and its roles. */
export function guildIdContext(guild: {
  readonly id: string;
  readonly roles: readonly Pick<RoleSource, 'id' | 'isEveryone'>[];
}): GuildIdContext {
  const everyone = guild.roles.find((role) => role.isEveryone);
  // A server always has its @everyone (docs/02); without it, nothing can be renamed.
  return { guildId: guild.id, everyoneRoleId: everyone?.id ?? guild.id };
}

/**
 * A role as bots read it: `@everyone` with the guild's id; the permissions translated, with the
 * compat ones; a bot's managed role is `managed` with `tags.bot_id`. Klang has one colour, no
 * icons and no role flags.
 */
export function toApiRole(context: GuildIdContext, role: RoleSource): APIRole {
  const compat =
    role.compatPermissions === null || role.compatPermissions === undefined
      ? null
      : BigInt(role.compatPermissions);
  const out: APIRole = {
    id: roleIdToApi(context, role.id),
    name: role.name,
    color: role.color,
    colors: { primary_color: role.color, secondary_color: null, tertiary_color: null },
    hoist: role.hoist,
    icon: null,
    unicode_emoji: null,
    position: role.position,
    permissions: permissionString(toDiscordBits(BigInt(role.permissions), compat)),
    managed: role.applicationId != null,
    mentionable: role.mentionable,
    flags: 0 as RoleFlags,
  };
  if (role.applicationId != null) out.tags = { bot_id: compatId(role.applicationId) };
  return out;
}

/**
 * A role's permissions a bot writes, as Klang stores them (the management routes, after
 * 0.0.25): Klang's bits for `roles.permissions` and the rest for `roles.compat_permissions`.
 */
export function roleBitsFromApi(discord: bigint): {
  permissions: bigint;
  compatPermissions: bigint;
} {
  const { klang, compat } = fromDiscordBits(discord);
  return { permissions: klang, compatPermissions: compat };
}

// --- Emojis and stickers --------------------------------------------------------------------

/** A server emoji: Klang's have no role restrictions and always need their colons. */
export function toApiEmoji(emoji: ServerEmoji): APIEmoji {
  return {
    id: compatId(emoji.id),
    name: emoji.name,
    animated: emoji.animated,
    roles: [],
    require_colons: true,
    managed: false,
    available: true,
  };
}

/** A server sticker. Its emoji is what Discord calls its tags (the autocomplete one). */
export function toApiSticker(guildId: string, sticker: ServerSticker): APISticker {
  return {
    id: compatId(sticker.id),
    name: sticker.name,
    description: null,
    tags: sticker.emoji,
    type: 2,
    format_type: toApiStickerFormat(sticker.animated),
    available: true,
    guild_id: compatId(guildId),
  };
}

/** A message's sticker, as a sticker item. */
export function toApiStickerItem(sticker: {
  readonly id: string;
  readonly name: string;
  readonly animated: boolean;
}): APIStickerItem {
  return {
    id: compatId(sticker.id),
    name: sticker.name,
    format_type: toApiStickerFormat(sticker.animated),
  };
}

// --- Channels -----------------------------------------------------------------------------

/**
 * What a server channel is made from: the bot gateway's view (`packages/gateway-core`) or the
 * API's query, with the **raw** overwrites (the people's view only carries resolved ones).
 */
export interface ChannelSource {
  readonly id: string;
  readonly guildId: string;
  readonly type: 'text' | 'voice' | 'category';
  readonly name: string;
  readonly topic: string | null;
  readonly position: number;
  readonly parentId: string | null;
  readonly lastMessageId: string | null;
  readonly userLimit: number | null;
  readonly rateLimitPerUser?: number | undefined;
  readonly nsfw?: boolean | undefined;
  readonly bitrate?: number | undefined;
  /** The channel's own overwrites. */
  readonly overwrites: readonly OverwriteSource[];
  /** Its category's, if it's in one: they're flattened into the channel's (docs/12, 9.2). */
  readonly categoryOverwrites?: readonly OverwriteSource[] | null | undefined;
}

/** The server channels a bot can be told about: text, voice and categories. */
export type ApiGuildChannel = APITextChannel | APIGuildVoiceChannel | APIGuildCategoryChannel;

/** Klang's voice channels have no bitrate setting: Discord's default. */
const DEFAULT_BITRATE = 64_000;

/**
 * A server channel as bots read it, with its overwrites flattened: one layer that gives the same
 * (or a bit less) than Klang's category inheritance, so `permissionsFor` gets it right.
 */
export function toApiChannel(context: GuildIdContext, channel: ChannelSource): ApiGuildChannel {
  const overwrites = flattenOverwrites(channel.categoryOverwrites, channel.overwrites).map((ow) =>
    toApiOverwrite(context, ow),
  );
  const base = {
    id: compatId(channel.id),
    guild_id: compatId(channel.guildId),
    name: channel.name,
    position: channel.position,
    permission_overwrites: overwrites,
    nsfw: channel.nsfw === true,
    flags: 0 as ChannelFlags,
  };
  if (channel.type === 'category') {
    return {
      ...base,
      type: ApiChannelType.GUILD_CATEGORY as ChannelType.GuildCategory,
      parent_id: null,
    };
  }
  const textual = {
    ...base,
    parent_id: compatIdOrNull(channel.parentId),
    last_message_id: compatIdOrNull(channel.lastMessageId),
    rate_limit_per_user: channel.rateLimitPerUser ?? 0,
  };
  if (channel.type === 'voice') {
    return {
      ...textual,
      type: ApiChannelType.GUILD_VOICE as ChannelType.GuildVoice,
      bitrate: channel.bitrate ?? DEFAULT_BITRATE,
      user_limit: channel.userLimit ?? 0,
      rtc_region: null,
    };
  }
  return {
    ...textual,
    type: ApiChannelType.GUILD_TEXT as ChannelType.GuildText,
    topic: channel.topic,
    default_auto_archive_duration: 10080,
  };
}

export interface ApiThreadOptions {
  /** The parent channel's slowmode, which is the one that counts in its threads (docs/04). */
  readonly rateLimitPerUser?: number | undefined;
  /** How many follow it, if the caller counted them (Discord stops counting at 50). */
  readonly memberCount?: number | undefined;
  /** When to decide whether it's active (tests). */
  readonly now?: number | undefined;
}

/**
 * A thread as bots read it: a public thread (type 11) whose "archived" is Klang's inactive (7
 * days without messages, computed on read) and which archives after a week, which is what Klang
 * does. It has no overwrites of its own: its permissions are its channel's.
 */
export function toApiThread(thread: Thread, options: ApiThreadOptions = {}): APIThreadChannel {
  const now = options.now ?? Date.now();
  const created = timestampOf(BigInt(thread.id));
  const archived = !isThreadActive(thread.lastMessageId, now);
  const lastActivity =
    thread.lastMessageId === null ? created : timestampOf(BigInt(thread.lastMessageId));
  const out: APIThreadChannel = {
    id: compatId(thread.id),
    type: ApiChannelType.PUBLIC_THREAD,
    guild_id: compatId(thread.guildId),
    parent_id: compatId(thread.parentId),
    name: thread.name,
    last_message_id: compatIdOrNull(thread.lastMessageId),
    rate_limit_per_user: options.rateLimitPerUser ?? 0,
    message_count: thread.messageCount,
    total_message_sent: thread.messageCount,
    // Both always there: discord.py reads them as required (a missing one crashed the bot on the
    // GUILD_CREATE of any server with an active thread) and JDA drops a thread without
    // `member_count`. The count is Discord's (capped at 50), 0 when the caller doesn't know it;
    // the owner, the deleted user's id when that account is gone or unknown (a message's thread).
    member_count: Math.min(options.memberCount ?? 0, 50),
    owner_id: thread.ownerId === null ? deletedApiUser().id : compatId(thread.ownerId),
    flags: 0 as ChannelFlags,
    thread_metadata: {
      archived,
      auto_archive_duration: 10080,
      archive_timestamp: new Date(
        archived ? lastActivity + THREAD_ACTIVE_MS : created,
      ).toISOString(),
      locked: thread.locked,
      create_timestamp: new Date(created).toISOString(),
    },
  };
  return out;
}

/**
 * A DM or a group as bots read it: its channel's id, without `guild_id`, and the others as
 * `recipients` (docs/12, 11.1). A bot is only ever in its own DMs, never in a group (docs/12, 1.4),
 * but the shape is there for completeness.
 */
export function toApiPrivateChannel(conversation: {
  readonly channelId: string;
  readonly type: 'dm' | 'group';
  readonly name: string | null;
  readonly iconUrl: string | null;
  readonly ownerId: string | null;
  readonly recipients: readonly UserSource[];
  readonly lastMessageId?: string | null | undefined;
}): APIDMChannel | APIGroupDMChannel {
  const base = {
    id: compatId(conversation.channelId),
    recipients: conversation.recipients.map((user) => toApiUser(user)),
    last_message_id: compatIdOrNull(conversation.lastMessageId),
    flags: 0 as ChannelFlags,
  };
  if (conversation.type === 'dm') {
    return { ...base, type: ApiChannelType.DM as ChannelType.DM, name: null };
  }
  const group: APIGroupDMChannel = {
    ...base,
    type: ApiChannelType.GROUP_DM,
    name: conversation.name,
    icon: imageHash(conversation.iconUrl),
  };
  if (conversation.ownerId !== null) group.owner_id = compatId(conversation.ownerId);
  return group;
}

// --- Guilds -------------------------------------------------------------------------------

/** What a guild is made from: Klang's server, with its roles (as `RoleSource`), emojis and stickers. */
export type GuildSource = Pick<
  ServerMeta,
  | 'id'
  | 'name'
  | 'iconUrl'
  | 'bannerUrl'
  | 'ownerId'
  | 'systemChannelId'
  | 'welcomeMessages'
  | 'memberCount'
  | 'tier'
  | 'verificationLevel'
  | 'raidAlerts'
  | 'joinsPause'
> & {
  readonly roles: readonly RoleSource[];
  readonly emojis: readonly ServerEmoji[];
  readonly stickers: readonly ServerSticker[];
};

/**
 * A guild as bots read it (`GET /guilds/{id}`, `GUILD_UPDATE`, inside `GUILD_CREATE`). Klang's
 * tier goes out as the premium tier (it's what decides its limits); what Klang doesn't have
 * goes out neutral. A server whose owner was deleted keeps a fixed id (the "deleted user's").
 */
export function toApiGuild(guild: GuildSource, now: number = Date.now()): APIGuild {
  const context = guildIdContext(guild);
  const pause = guild.joinsPause;
  return {
    id: compatId(guild.id),
    name: guild.name,
    icon: imageHash(guild.iconUrl),
    splash: null,
    discovery_splash: null,
    banner: imageHash(guild.bannerUrl),
    description: null,
    owner_id: guild.ownerId === null ? deletedApiUser().id : compatId(guild.ownerId),
    afk_channel_id: null,
    afk_timeout: 300,
    widget_enabled: false,
    widget_channel_id: null,
    verification_level: toApiVerificationLevel(guild.verificationLevel),
    default_message_notifications: 1,
    explicit_content_filter: 0,
    roles: guild.roles.map((role) => toApiRole(context, role)),
    emojis: guild.emojis.map(toApiEmoji),
    stickers: guild.stickers.map((sticker) => toApiSticker(guild.id, sticker)),
    features: toApiGuildFeatures(guild, now) as string[] as GuildFeature[],
    mfa_level: 0,
    application_id: null,
    system_channel_id: compatIdOrNull(guild.systemChannelId),
    // Klang's only system message there is the welcome: without it, joins are suppressed.
    system_channel_flags: (guild.welcomeMessages ? 0 : 1) as GuildSystemChannelFlags,
    rules_channel_id: null,
    max_presences: null,
    max_members: 500_000,
    vanity_url_code: null,
    premium_tier: Math.min(Math.max(guild.tier, 0), 3),
    premium_subscription_count: 0,
    preferred_locale: 'en-US' as APIGuild['preferred_locale'],
    public_updates_channel_id: null,
    max_video_channel_users: 25,
    max_stage_video_channel_users: 0,
    approximate_member_count: guild.memberCount,
    nsfw_level: 0,
    premium_progress_bar_enabled: false,
    hub_type: null,
    safety_alerts_channel_id: null,
    incidents_data:
      pause !== null && joinsPausedNow(pause, now)
        ? { invites_disabled_until: pause.until, dms_disabled_until: null }
        : null,
  };
}

/** A guild that's coming (in the `READY`) or that went away for the bot (`GUILD_DELETE`). */
export function toApiUnavailableGuild(guildId: string, unavailable = true): APIUnavailableGuild {
  return { id: compatId(guildId), unavailable };
}

export interface GuildCreateParts {
  /** When the bot joined (its `guild_members.joined_at`). */
  readonly joinedAt: string;
  /** The channels it sees, as `toApiChannel` made them. */
  readonly channels: readonly ApiGuildChannel[];
  /** The active threads of the channels it sees, as `toApiThread` made them. */
  readonly threads: readonly APIThreadChannel[];
  /**
   * The members it gets: all of them below `large_threshold` and with `GUILD_MEMBERS`, if not
   * only itself (`guildCreateMembers` in intents.ts decides).
   */
  readonly members: readonly APIGuildMember[];
  /** `member_count > large_threshold`. */
  readonly large: boolean;
}

/**
 * The `GUILD_CREATE` a bot gets after its `READY`, one per server (docs/12, 12.3): the guild, and
 * the lists Klang doesn't have **empty but present** (presences, voice states, stages, events,
 * soundboard), which strict libraries require.
 */
export function toApiGuildCreate(
  guild: GuildSource,
  parts: GuildCreateParts,
  now: number = Date.now(),
): GatewayGuildCreateDispatchData {
  return {
    ...toApiGuild(guild, now),
    joined_at: parts.joinedAt,
    large: parts.large,
    unavailable: false,
    member_count: guild.memberCount,
    voice_states: [],
    members: [...parts.members],
    channels: [...parts.channels],
    threads: [...parts.threads],
    presences: [],
    stage_instances: [],
    guild_scheduled_events: [],
    soundboard_sounds: [],
  };
}

/** Every `APIChannel` the converters make (for callers typing a list of them). */
export type ApiAnyChannel = ApiGuildChannel | APIThreadChannel | APIDMChannel | APIGroupDMChannel;
export type { APIChannel };

// --- Invites ------------------------------------------------------------------------------

/** Where an invite leads, as the converters take it. */
export interface InviteParts {
  readonly guild: Pick<GuildSource, 'id' | 'name' | 'iconUrl' | 'bannerUrl' | 'verificationLevel'>;
  /** `null`: a server's custom link without a welcome channel. */
  readonly channel: {
    readonly id: string;
    readonly name: string;
    readonly type: 'text' | 'voice' | 'category';
  } | null;
  readonly inviter?: UserSource | null | undefined;
}

function inviteChannelType(type: 'text' | 'voice' | 'category') {
  if (type === 'voice') return ApiChannelType.GUILD_VOICE;
  if (type === 'category') return ApiChannelType.GUILD_CATEGORY;
  return ApiChannelType.GUILD_TEXT;
}

/** What every invite carries: the code, where it leads, who made it and until when. */
function inviteBase(code: string, expiresAt: string | null, parts: InviteParts): APIInvite {
  const out: APIInvite = {
    code,
    type: 0,
    guild: {
      id: compatId(parts.guild.id),
      name: parts.guild.name,
      icon: imageHash(parts.guild.iconUrl),
      splash: null,
      banner: imageHash(parts.guild.bannerUrl),
      description: null,
      features: [],
      verification_level: toApiVerificationLevel(parts.guild.verificationLevel),
      vanity_url_code: null,
      nsfw_level: 0,
      premium_subscription_count: 0,
    },
    channel:
      parts.channel === null
        ? null
        : {
            id: compatId(parts.channel.id),
            name: parts.channel.name,
            type: inviteChannelType(parts.channel.type) as ChannelType,
          },
    expires_at: expiresAt,
  };
  if (parts.inviter != null) out.inviter = toApiUser(parts.inviter);
  return out;
}

/**
 * An invite as bots read it, with its metadata (creating one, a channel's or a server's list):
 * `max_age` comes from its creation and expiry; Klang has no temporary membership.
 */
export function toApiInvite(invite: Invite, parts: InviteParts): APIExtendedInvite {
  return {
    ...inviteBase(invite.code, invite.expiresAt, parts),
    uses: invite.uses,
    max_uses: invite.maxUses,
    max_age:
      invite.expiresAt === null
        ? 0
        : Math.max(
            0,
            Math.round((Date.parse(invite.expiresAt) - Date.parse(invite.createdAt)) / 1000),
          ),
    temporary: false,
    created_at: invite.createdAt,
  };
}

/**
 * An invite as anyone with its code reads it (`GET /invites/{code}`): where it leads, without
 * its metadata, and with `with_counts` how many people are in and online.
 */
export function toApiInvitePreview(
  invite: { readonly code: string; readonly expiresAt: string | null },
  parts: InviteParts & {
    readonly counts?: { readonly members: number; readonly online: number } | undefined;
  },
): APIInvite {
  const out = inviteBase(invite.code, invite.expiresAt, parts);
  if (parts.counts !== undefined) {
    out.approximate_member_count = parts.counts.members;
    out.approximate_presence_count = parts.counts.online;
  }
  return out;
}

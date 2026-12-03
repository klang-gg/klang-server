/**
 * An interaction in Discord's shape (Klang 0.0.26, U3; docs/12, 6.3 and 12.4): what the API
 * builds **once** when someone uses a command (`POST /api/v1/interactions`) and what reaches the
 * bot unchanged, through its gateway (`INTERACTION_CREATE`) or its interactions URL (U5).
 *
 * Everything comes in with Klang's internal ids and goes out with compatible ones: the command,
 * the options that name a person, a role or a channel, the `resolved` maps and their keys, the
 * channel, the member and its roles. `@everyone` goes out as the guild's id, as everywhere in the
 * compatible layer. Permissions go out as Discord's bits of what Klang resolved
 * (`resolvedDiscordBits`: what the person or the bot can do there, never `compat`).
 *
 * Klang only installs bots in servers, so an interaction is always of a server install
 * (`authorizing_integration_owners["0"]`), in a server (`context` 0, with `member`) or in the DM
 * with the bot (`context` 1, with `user`). Servers have no locale: `guild_locale` is `en-US`,
 * like the `preferred_locale` of `GUILD_CREATE`.
 */
import {
  CommandOptionType,
  CommandType,
  type CommandValue,
  type DiscordLocale,
  type Thread,
} from '@klang/shared';
import type {
  APIApplicationCommandAutocompleteInteraction,
  APIApplicationCommandInteraction,
  APIAttachment,
  APIInteractionDataResolvedChannel,
  APIInteractionDataResolvedGuildMember,
  APIInteractionGuildMember,
  APIMessage,
  APIMessageComponentInteraction,
  APIModalSubmitInteraction,
  APIRole,
  APIUser,
} from 'discord-api-types/v10';

import { toApiRole, toApiThread, type RoleSource } from './guilds.js';
import { compatId, compatIdOrNull, roleIdToApi, type GuildIdContext } from './ids.js';
import { permissionString, resolvedDiscordBits } from './permissions.js';
import { ApiChannelType, toApiChannelType } from './types.js';
import { toApiMemberWithoutUser, toApiUser, type MemberSource, type UserSource } from './users.js';

/**
 * Discord's interaction types: Klang sends a command, autocomplete and, from 0.0.27, a component
 * and a modal sent.
 */
export const ApiInteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const;

/** What a bot gets: a command (2) or an autocomplete (4), in a server or in its DM. */
export type ApiInteraction =
  APIApplicationCommandInteraction | APIApplicationCommandAutocompleteInteraction;

/** A member as an interaction carries it: with its permissions in that channel (Klang's bits). */
export interface InteractionMemberSource extends MemberSource {
  readonly permissions: bigint;
}

/**
 * A server channel or thread as an interaction carries it (where it was used, or one an option
 * names): the fields of a partial channel, and the **user's** permissions in it.
 */
export interface InteractionChannelSource {
  readonly id: string;
  readonly guildId: string;
  readonly type: 'text' | 'voice' | 'category' | 'thread';
  readonly name: string;
  /** Its category or, in a thread, its channel. */
  readonly parentId: string | null;
  readonly topic?: string | null | undefined;
  readonly position?: number | undefined;
  readonly nsfw?: boolean | undefined;
  readonly lastMessageId?: string | null | undefined;
  readonly rateLimitPerUser?: number | undefined;
  /** The person's permissions there (Klang's bits). */
  readonly permissions: bigint;
  /** A thread's own data (`thread_metadata`). */
  readonly thread?: Thread | undefined;
}

/** What `resolved` is made from: the ones an option or the target names, internal ids. */
export interface InteractionResolvedSource {
  readonly users?: readonly UserSource[] | undefined;
  /** By their user's id; only in a server. */
  readonly members?: readonly InteractionMemberSource[] | undefined;
  readonly roles?: readonly RoleSource[] | undefined;
  readonly channels?: readonly InteractionChannelSource[] | undefined;
  /** Already in Discord's shape (the API converts it with the bot's reading rules). */
  readonly messages?: readonly APIMessage[] | undefined;
  /**
   * The files a person uploaded in a modal (0.0.28, U7), already in Discord's shape (`ephemeral`,
   * the API builds them): `resolved.attachments`, by id.
   */
  readonly attachments?: readonly APIAttachment[] | undefined;
}

interface InteractionBaseSource {
  readonly id: string;
  readonly applicationId: string;
  /** 2, a command; 4, autocomplete. */
  readonly type: 2 | 4;
  /** The interaction's token, in clear: the only place it ever goes. */
  readonly token: string;
  readonly command: {
    readonly id: string;
    readonly type: number;
    /** The canonical name, the bot's. */
    readonly name: string;
    /** A server's own command: its guild. */
    readonly guildId: string | null;
  };
  /** The checked values (`validateCommandValues`), internal ids. */
  readonly options: readonly CommandValue[];
  /** USER and MESSAGE commands. */
  readonly targetId: string | null;
  readonly resolved: InteractionResolvedSource;
  readonly user: UserSource;
  /** The bot's permissions in the channel (Klang's bits): `app_permissions`. */
  readonly appPermissions: bigint;
  /** The person's language as a Discord locale (`discordLocaleOf`). */
  readonly locale: DiscordLocale;
  /** Bytes the answer may attach (the free plan's: bots get no plan). */
  readonly attachmentSizeLimit: number;
}

export interface GuildInteractionSource extends InteractionBaseSource {
  readonly place: 'guild';
  readonly context: GuildIdContext;
  readonly channel: InteractionChannelSource;
  readonly member: InteractionMemberSource;
}

export interface DmInteractionSource extends InteractionBaseSource {
  readonly place: 'bot_dm';
  /** The DM's channel. */
  readonly channelId: string;
  readonly lastMessageId?: string | null | undefined;
}

export type InteractionSource = GuildInteractionSource | DmInteractionSource;

/** Klang's servers have no locale: what Discord says of a server without one. */
const GUILD_LOCALE = 'en-US';

/** A channel as `resolved.channels` and `channel` carry it. */
export function toApiInteractionChannel(
  channel: InteractionChannelSource,
): APIInteractionDataResolvedChannel & Record<string, unknown> {
  const permissions = permissionString(resolvedDiscordBits(channel.permissions));
  if (channel.type === 'thread' && channel.thread !== undefined) {
    const thread = toApiThread(channel.thread, { rateLimitPerUser: channel.rateLimitPerUser });
    return {
      id: compatId(channel.id),
      type: ApiChannelType.PUBLIC_THREAD,
      name: channel.name,
      guild_id: compatId(channel.guildId),
      parent_id: thread.parent_id ?? null,
      last_message_id: compatIdOrNull(channel.lastMessageId),
      rate_limit_per_user: channel.rateLimitPerUser ?? 0,
      thread_metadata: thread.thread_metadata,
      flags: 0,
      permissions,
    } as APIInteractionDataResolvedChannel & Record<string, unknown>;
  }
  const out: Record<string, unknown> = {
    id: compatId(channel.id),
    type: toApiChannelType(channel.type),
    name: channel.name,
    guild_id: compatId(channel.guildId),
    parent_id: compatIdOrNull(channel.parentId),
    nsfw: channel.nsfw === true,
    flags: 0,
    permissions,
  };
  if (channel.position !== undefined) out['position'] = channel.position;
  if (channel.type !== 'category') {
    out['last_message_id'] = compatIdOrNull(channel.lastMessageId);
    out['rate_limit_per_user'] = channel.rateLimitPerUser ?? 0;
  }
  if (channel.type === 'text') out['topic'] = channel.topic ?? null;
  // Built field by field from Klang's channel; discord-api-types' union of channel types
  // can't follow a record.
  return out as unknown as APIInteractionDataResolvedChannel & Record<string, unknown>;
}

function toApiResolvedMember(
  context: GuildIdContext,
  member: InteractionMemberSource,
): APIInteractionDataResolvedGuildMember {
  const { deaf: _deaf, mute: _mute, ...rest } = toApiMemberWithoutUser(context, member);
  return { ...rest, permissions: permissionString(resolvedDiscordBits(member.permissions)) };
}

/** A role id from an option (internal) as the bot reads it: `@everyone` is the guild's id. */
function referenceToApi(
  value: string,
  type: number,
  context: GuildIdContext | null,
  roleIds: ReadonlySet<string>,
): string {
  const isRole =
    type === CommandOptionType.ROLE ||
    (type === CommandOptionType.MENTIONABLE && roleIds.has(value));
  return isRole && context !== null ? roleIdToApi(context, value) : compatId(value);
}

const REFERENCE_TYPES: ReadonlySet<number> = new Set([
  CommandOptionType.USER,
  CommandOptionType.CHANNEL,
  CommandOptionType.ROLE,
  CommandOptionType.MENTIONABLE,
]);

/** The checked values as `data.options`: the references with compatible ids. */
export function toApiInteractionOptions(
  options: readonly CommandValue[],
  context: GuildIdContext | null,
  roleIds: ReadonlySet<string> = new Set(),
): Record<string, unknown>[] {
  return options.map((option) => {
    const out: Record<string, unknown> = { name: option.name, type: option.type };
    if (option.options !== undefined) {
      out['options'] = toApiInteractionOptions(option.options, context, roleIds);
    }
    if (option.value !== undefined) {
      out['value'] =
        REFERENCE_TYPES.has(option.type) &&
        typeof option.value === 'string' &&
        option.focused !== true
          ? referenceToApi(option.value, option.type, context, roleIds)
          : option.value;
    }
    if (option.focused === true) out['focused'] = true;
    return out;
  });
}

function toApiResolved(
  source: InteractionResolvedSource,
  context: GuildIdContext | null,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (source.users !== undefined && source.users.length > 0) {
    const users: Record<string, APIUser> = {};
    for (const user of source.users) users[compatId(user.id)] = toApiUser(user);
    out['users'] = users;
  }
  if (context !== null && source.members !== undefined && source.members.length > 0) {
    const members: Record<string, APIInteractionDataResolvedGuildMember> = {};
    for (const member of source.members) {
      members[compatId(member.user.id)] = toApiResolvedMember(context, member);
    }
    out['members'] = members;
  }
  if (context !== null && source.roles !== undefined && source.roles.length > 0) {
    const roles: Record<string, APIRole> = {};
    for (const role of source.roles) {
      const api = toApiRole(context, role);
      roles[api.id] = api;
    }
    out['roles'] = roles;
  }
  if (source.channels !== undefined && source.channels.length > 0) {
    const channels: Record<string, APIInteractionDataResolvedChannel> = {};
    for (const channel of source.channels) {
      channels[compatId(channel.id)] = toApiInteractionChannel(channel);
    }
    out['channels'] = channels;
  }
  if (source.messages !== undefined && source.messages.length > 0) {
    const messages: Record<string, APIMessage> = {};
    for (const message of source.messages) messages[message.id] = message;
    out['messages'] = messages;
  }
  if (source.attachments !== undefined && source.attachments.length > 0) {
    const attachments: Record<string, APIAttachment> = {};
    for (const attachment of source.attachments) attachments[attachment.id] = attachment;
    out['attachments'] = attachments;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The interaction member: the member with its user and its permissions in the channel. */
function toApiInteractionMember(
  context: GuildIdContext,
  member: InteractionMemberSource,
): APIInteractionGuildMember {
  return {
    ...toApiMemberWithoutUser(context, member),
    user: toApiUser(member.user),
    permissions: permissionString(resolvedDiscordBits(member.permissions)),
  };
}

/**
 * The interaction a bot gets (docs/12, 6.3): built once, the same by gateway and by HTTP. Field
 * by field, as Discord sends it; `data.resolved` only with what the options or the target name.
 */
export function toApiInteraction(source: InteractionSource): ApiInteraction {
  const context = source.place === 'guild' ? source.context : null;
  const roleIds = new Set((source.resolved.roles ?? []).map((role) => role.id));
  const data: Record<string, unknown> = {
    id: compatId(source.command.id),
    name: source.command.name,
    type: source.command.type,
  };
  if (source.command.guildId !== null) data['guild_id'] = compatId(source.command.guildId);
  if (source.command.type === CommandType.CHAT_INPUT && source.options.length > 0) {
    data['options'] = toApiInteractionOptions(source.options, context, roleIds);
  }
  if (source.targetId !== null) data['target_id'] = compatId(source.targetId);
  const resolved = toApiResolved(source.resolved, context);
  if (resolved !== undefined) data['resolved'] = resolved;
  // Built field by field from checked values; discord-api-types' unions of the interaction
  // variants (command types, guild or DM) can't follow a record.
  return envelope(source, source.type, data) as unknown as ApiInteraction;
}

// --- Components and modals (Klang 0.0.27, U3) --------------------------------------------------

/** What every interaction carries besides its `data`: who, where, and with what permissions. */
type EnvelopeSource =
  | Omit<GuildInteractionSource, 'type' | 'command' | 'options' | 'targetId' | 'resolved'>
  | Omit<DmInteractionSource, 'type' | 'command' | 'options' | 'targetId' | 'resolved'>;

/** A component pressed or chosen (`MESSAGE_COMPONENT`, 3). */
export type ComponentInteractionSource = EnvelopeSource & {
  /** The message with the component, already in Discord's shape (as that bot reads it). */
  readonly message: APIMessage;
  readonly customId: string;
  /** 2 a button; 3 and 5-8 the selects. */
  readonly componentType: number;
  /** A select's values, internal ids for people, roles and channels. */
  readonly values?: readonly string[] | undefined;
  /** The people, roles and channels the values name (entity selects only). */
  readonly resolved: InteractionResolvedSource;
};

/** A modal sent (`MODAL_SUBMIT`, 5). */
export type ModalSubmitInteractionSource = EnvelopeSource & {
  readonly customId: string;
  /** `toApiModalSubmitComponents` (components.ts): already in Discord's shape. */
  readonly components: readonly Record<string, unknown>[];
  readonly resolved: InteractionResolvedSource;
  /** The message of the component that opened it, if a component did. */
  readonly message?: APIMessage | null | undefined;
};

/**
 * A select's values as the bot reads them: a text select's as they are; people and channels with
 * compatible ids; roles too, with `@everyone` as the guild's id (a mentionable's, by whether it's
 * one of the roles in `resolved`).
 */
function toApiComponentValues(
  componentType: number,
  values: readonly string[],
  context: GuildIdContext | null,
  roleIds: ReadonlySet<string>,
): string[] {
  if (componentType === 3) return [...values];
  return values.map((value) => {
    const isRole = componentType === 6 || (componentType === 7 && roleIds.has(value));
    return isRole && context !== null ? roleIdToApi(context, value) : compatId(value);
  });
}

/**
 * The interaction of a component (Discord's `MESSAGE_COMPONENT`): `data` with `custom_id`,
 * `component_type`, a select's `values` and, for the people, roles and channels, `resolved`;
 * and the `message` it belongs to. Built once, the same by gateway and by HTTP.
 */
export function toApiComponentInteraction(source: ComponentInteractionSource): ApiAnyInteraction {
  const context = source.place === 'guild' ? source.context : null;
  const roleIds = new Set((source.resolved.roles ?? []).map((role) => role.id));
  const data: Record<string, unknown> = {
    custom_id: source.customId,
    component_type: source.componentType,
  };
  if (source.values !== undefined) {
    data['values'] = toApiComponentValues(source.componentType, source.values, context, roleIds);
  }
  const resolved = toApiResolved(source.resolved, context);
  if (resolved !== undefined) data['resolved'] = resolved;
  const out = envelope(source, 3, data);
  out['message'] = source.message;
  return out as unknown as ApiAnyInteraction;
}

/**
 * The interaction of a modal sent (Discord's `MODAL_SUBMIT`): `data` with the modal's
 * `custom_id`, its `components` with what was written and chosen, and `resolved` for the people,
 * roles and channels chosen; with `message` when a component opened it.
 */
export function toApiModalSubmitInteraction(
  source: ModalSubmitInteractionSource,
): ApiAnyInteraction {
  const context = source.place === 'guild' ? source.context : null;
  const data: Record<string, unknown> = {
    custom_id: source.customId,
    components: source.components,
  };
  const resolved = toApiResolved(source.resolved, context);
  if (resolved !== undefined) data['resolved'] = resolved;
  const out = envelope(source, 5, data);
  if (source.message !== undefined && source.message !== null) out['message'] = source.message;
  return out as unknown as ApiAnyInteraction;
}

/** Any interaction Klang sends a bot. */
export type ApiAnyInteraction =
  ApiInteraction | APIMessageComponentInteraction | APIModalSubmitInteraction;

/** The fields around `data`, the same for every interaction type. */
function envelope(source: EnvelopeSource, type: number, data: Record<string, unknown>) {
  const out: Record<string, unknown> = {
    id: compatId(source.id),
    application_id: compatId(source.applicationId),
    type,
    data,
    token: source.token,
    version: 1,
    app_permissions: permissionString(resolvedDiscordBits(source.appPermissions)),
    locale: source.locale,
    entitlements: [],
    attachment_size_limit: source.attachmentSizeLimit,
  };

  if (source.place === 'guild') {
    const guildId = compatId(source.context.guildId);
    const channel = toApiInteractionChannel(source.channel);
    out['guild_id'] = guildId;
    out['guild'] = { id: guildId, locale: GUILD_LOCALE, features: [] };
    out['guild_locale'] = GUILD_LOCALE;
    out['channel'] = channel;
    out['channel_id'] = channel.id;
    out['member'] = toApiInteractionMember(source.context, source.member);
    out['authorizing_integration_owners'] = { '0': guildId };
    out['context'] = 0;
  } else {
    const channelId = compatId(source.channelId);
    out['channel'] = {
      id: channelId,
      type: ApiChannelType.DM,
      last_message_id: compatIdOrNull(source.lastMessageId),
      flags: 0,
      recipients: [toApiUser(source.user)],
    };
    out['channel_id'] = channelId;
    out['user'] = toApiUser(source.user);
    // A server install used in the DM with its bot: Discord's owner of a guild install there is "0".
    out['authorizing_integration_owners'] = { '0': '0' };
    out['context'] = 1;
  }
  return out;
}

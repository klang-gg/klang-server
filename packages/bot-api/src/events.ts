/**
 * The small dispatch payloads of the bot gateway (docs/12, appendix A), made from Klang's events
 * (`packages/protocol`): what's deleted, reactions, typing, members, roles and threads. The big
 * objects (messages, channels, guilds) have their own converters; these only rename and
 * translate the ids.
 */
import type {
  APIGuildMember,
  APIRole,
  APIUser,
  GatewayChannelPinsUpdateDispatchData,
  GatewayGuildRoleDeleteDispatchData,
  GatewayMessageDeleteBulkDispatchData,
  GatewayMessageDeleteDispatchData,
  GatewayMessageReactionAddDispatchData,
  GatewayMessageReactionRemoveAllDispatchData,
  GatewayMessageReactionRemoveDispatchData,
  GatewayMessageReactionRemoveEmojiDispatchData,
  GatewayThreadDeleteDispatchData,
  GatewayTypingStartDispatchData,
} from 'discord-api-types/v10';

import type { ApiAuditLogEntry } from './audit-log.js';
import { compatId, roleIdToApi, type GuildIdContext } from './ids.js';
import { toApiThreadMember } from './management.js';
import { toApiPartialEmoji } from './messages.js';
import { ApiChannelType } from './types.js';
import { toApiMember, toApiUser, type MemberSource, type UserSource } from './users.js';

/** Where an event happened: a server's channel (with its guild) or a DM's (without). */
export interface EventPlace {
  readonly guildId: string;
  readonly channelId: string;
  /** A DM's channel: no `guild_id`. */
  readonly private?: boolean | undefined;
}

function placeOf(place: EventPlace): { channel_id: string; guild_id?: string } {
  return place.private === true
    ? { channel_id: compatId(place.channelId) }
    : { channel_id: compatId(place.channelId), guild_id: compatId(place.guildId) };
}

/** `MESSAGE_DELETE`. Klang's `purged` (a tombstone that disappears) is a delete for a bot too. */
export function toApiMessageDeleteEvent(
  place: EventPlace,
  messageId: string,
): GatewayMessageDeleteDispatchData {
  return { id: compatId(messageId), ...placeOf(place) };
}

/** `MESSAGE_DELETE_BULK`. */
export function toApiMessageDeleteBulkEvent(
  place: EventPlace,
  messageIds: readonly string[],
): GatewayMessageDeleteBulkDispatchData {
  return { ids: messageIds.map((id) => compatId(id)), ...placeOf(place) };
}

/** `MESSAGE_REACTION_REMOVE`: who, where and which emoji (Klang has no super reactions). */
export function toApiReactionRemoveEvent(
  place: EventPlace,
  reaction: { readonly messageId: string; readonly userId: string; readonly emoji: string },
): GatewayMessageReactionRemoveDispatchData {
  return {
    user_id: compatId(reaction.userId),
    message_id: compatId(reaction.messageId),
    ...placeOf(place),
    emoji: toApiPartialEmoji(reaction.emoji),
    burst: false,
    type: 0,
  };
}

/**
 * `MESSAGE_REACTION_ADD`: the same, with the reactor's member in a server (from the gateway's
 * cache, never queried in the fanout) and the message's author if the caller knows it.
 */
export function toApiReactionAddEvent(
  place: EventPlace,
  reaction: {
    readonly messageId: string;
    readonly userId: string;
    readonly emoji: string;
    readonly member?: MemberSource | undefined;
    readonly context?: GuildIdContext | undefined;
    readonly messageAuthorId?: string | null | undefined;
  },
): GatewayMessageReactionAddDispatchData {
  const event: GatewayMessageReactionAddDispatchData = {
    ...toApiReactionRemoveEvent(place, reaction),
    burst_colors: [],
  };
  if (place.private !== true && reaction.member !== undefined && reaction.context !== undefined) {
    event.member = toApiMember(reaction.context, reaction.member);
  }
  if (reaction.messageAuthorId != null)
    event.message_author_id = compatId(reaction.messageAuthorId);
  return event;
}

/** `MESSAGE_REACTION_REMOVE_EMOJI`. */
export function toApiReactionRemoveEmojiEvent(
  place: EventPlace,
  messageId: string,
  emoji: string,
): GatewayMessageReactionRemoveEmojiDispatchData {
  return { message_id: compatId(messageId), ...placeOf(place), emoji: toApiPartialEmoji(emoji) };
}

/** `MESSAGE_REACTION_REMOVE_ALL`. */
export function toApiReactionRemoveAllEvent(
  place: EventPlace,
  messageId: string,
): GatewayMessageReactionRemoveAllDispatchData {
  return { message_id: compatId(messageId), ...placeOf(place) };
}

/** `TYPING_START`, with the member in a server. Klang's `timestamp` is already Unix seconds. */
export function toApiTypingStartEvent(
  place: EventPlace,
  typing: {
    readonly userId: string;
    readonly timestamp: number;
    readonly member?: MemberSource | undefined;
    readonly context?: GuildIdContext | undefined;
  },
): GatewayTypingStartDispatchData {
  const event: GatewayTypingStartDispatchData = {
    user_id: compatId(typing.userId),
    timestamp: typing.timestamp,
    ...placeOf(place),
  };
  if (place.private !== true && typing.member !== undefined && typing.context !== undefined) {
    event.member = toApiMember(typing.context, typing.member);
  }
  return event;
}

/** `GUILD_MEMBER_ADD` and `GUILD_MEMBER_UPDATE`: the whole member and its guild. */
export function toApiGuildMemberEvent(
  context: GuildIdContext,
  member: MemberSource,
): APIGuildMember & { guild_id: string } {
  return { ...toApiMember(context, member), guild_id: compatId(context.guildId) };
}

/** `GUILD_MEMBER_REMOVE`: the guild and the user who left. */
export function toApiGuildMemberRemoveEvent(
  guildId: string,
  user: UserSource,
): { guild_id: string; user: APIUser } {
  return { guild_id: compatId(guildId), user: toApiUser(user) };
}

/** `GUILD_ROLE_CREATE` and `GUILD_ROLE_UPDATE`: the role (from `toApiRole`) and its guild. */
export function toApiGuildRoleEvent(
  guildId: string,
  role: APIRole,
): { guild_id: string; role: APIRole } {
  return { guild_id: compatId(guildId), role };
}

/** `GUILD_ROLE_DELETE`. */
export function toApiGuildRoleDeleteEvent(
  context: GuildIdContext,
  roleId: string,
): GatewayGuildRoleDeleteDispatchData {
  return { guild_id: compatId(context.guildId), role_id: roleIdToApi(context, roleId) };
}

/** `THREAD_DELETE`: the thread's id, its channel and its type. */
export function toApiThreadDeleteEvent(thread: {
  readonly id: string;
  readonly guildId: string;
  readonly parentId: string;
}): GatewayThreadDeleteDispatchData {
  return {
    id: compatId(thread.id),
    guild_id: compatId(thread.guildId),
    parent_id: compatId(thread.parentId),
    type: ApiChannelType.PUBLIC_THREAD,
  };
}

/**
 * `CHANNEL_PINS_UPDATE` (0.0.27, U12). Klang's event says which message was pinned or unpinned and
 * when; Discord's, when the channel's latest pin is. On a pin that's this one (`pinnedAt`, the
 * newest by definition); on an unpin the latest left isn't in the event, so it goes as `null`, as
 * Discord sends it for a channel without pins: the libraries only keep it as a date.
 */
export function toApiChannelPinsUpdateEvent(
  place: EventPlace,
  pinnedAt: string | null,
): GatewayChannelPinsUpdateDispatchData {
  return { ...placeOf(place), last_pin_timestamp: pinnedAt };
}

// --- Threads' members, a channel's threads and the audit log (0.0.28, U6) ---------------------

/** Who started or stopped following a thread, as Klang's `THREAD_MEMBERS_UPDATE` carries it. */
export interface ThreadMembersSource {
  readonly guildId: string;
  readonly threadId: string;
  readonly memberCount: number;
  readonly added: readonly { readonly userId: string; readonly joinedAt: string }[];
  readonly removedIds: readonly string[];
}

/**
 * `THREAD_MEMBERS_UPDATE`: the thread, its guild, how many follow it (capped at 50, as Discord's)
 * and who joined (thread members, with their guild member when the gateway has it in memory) or
 * left. A list that's empty doesn't go, as in Discord.
 */
export function toApiThreadMembersUpdateEvent(
  source: ThreadMembersSource,
  members?: {
    readonly context: GuildIdContext;
    readonly of: (userId: string) => MemberSource | undefined;
  },
): {
  id: string;
  guild_id: string;
  member_count: number;
  added_members?: (ReturnType<typeof toApiThreadMember> & { member?: APIGuildMember })[];
  removed_member_ids?: string[];
} {
  const out: ReturnType<typeof toApiThreadMembersUpdateEvent> = {
    id: compatId(source.threadId),
    guild_id: compatId(source.guildId),
    member_count: Math.min(source.memberCount, 50),
  };
  if (source.added.length > 0) {
    out.added_members = source.added.map((added) => {
      const member = members?.of(added.userId);
      const threadMember = toApiThreadMember({
        threadId: source.threadId,
        userId: added.userId,
        joinedAt: added.joinedAt,
      });
      return member === undefined || members === undefined
        ? threadMember
        : { ...threadMember, member: toApiMember(members.context, member) };
    });
  }
  if (source.removedIds.length > 0) {
    out.removed_member_ids = source.removedIds.map((id) => compatId(id));
  }
  return out;
}

/**
 * `THREAD_LIST_SYNC`: the active threads of channels a bot has just come to see (an overwrite or a
 * role gave it access), and its own thread members among them. `channel_ids` says which channels
 * the list is complete for.
 */
export function toApiThreadListSyncEvent(input: {
  readonly guildId: string;
  readonly channelIds: readonly string[];
  readonly threads: readonly unknown[];
  readonly members: readonly ReturnType<typeof toApiThreadMember>[];
}): {
  guild_id: string;
  channel_ids: string[];
  threads: unknown[];
  members: ReturnType<typeof toApiThreadMember>[];
} {
  return {
    guild_id: compatId(input.guildId),
    channel_ids: input.channelIds.map((id) => compatId(id)),
    threads: [...input.threads],
    members: [...input.members],
  };
}

/** `GUILD_AUDIT_LOG_ENTRY_CREATE`: the entry as `GET /audit-logs` gives it, with its guild. */
export function toApiAuditLogEntryEvent(
  guildId: string,
  entry: ApiAuditLogEntry,
): ApiAuditLogEntry & { guild_id: string } {
  return { ...entry, guild_id: compatId(guildId) };
}

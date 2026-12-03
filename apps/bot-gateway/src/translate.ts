/**
 * Klang's events (`packages/protocol`, as the API publishes them in `guild:{id}`) as the
 * dispatches a bot expects (docs/03, the bot gateway, events; docs/12, appendix A).
 *
 * **Once per event**, not per bot (docs/03, rule 1): this returns the dispatch in Discord's shape
 * and the gateway then decides, per session, whether it gets it (its view, its intents) and
 * which variant (`MESSAGE_CONTENT`). Without Postgres: the members come from the server's memory
 * (`GuildMemory`), which this keeps up to date with `GUILD_MEMBER_*` and `USER_PROFILE_UPDATE`,
 * and the message a reply answers, from the recent ones seen here.
 *
 * What changes a server's structure (channels, roles, the guild, emojis) isn't translated here:
 * it's `'rebuild'`, and the view diff (snapshots.ts) sends what changed.
 */
import {
  isVisibleToBots,
  toApiAutoModRule,
  toApiChannelPinsUpdateEvent,
  toApiPollVoteEvents,
  toApiGuildBanEvent,
  toApiGuildMemberEvent,
  toApiGuildMemberRemoveEvent,
  toApiMessageDeleteBulkEvent,
  toApiMessageDeleteEvent,
  toApiMessageEvent,
  toApiReactionAddEvent,
  toApiReactionRemoveAllEvent,
  toApiReactionRemoveEmojiEvent,
  toApiReactionRemoveEvent,
  toApiThread,
  toApiThreadDeleteEvent,
  toApiWebhooksUpdateEvent,
  type ApiMessageEvent,
  type EventPlace,
  type GuildIdContext,
  type KlangChannelType,
  type MemberSource,
  type UserSource,
} from '@klang/bot-api';
import {
  GatewayEvent,
  type ChannelPinsUpdatePayload,
  type GuildBanPayload,
  type PollVoteUpdatePayload,
} from '@klang/protocol';
import type { AutomodRule, GuildMember, Message, Thread } from '@klang/shared';

/** What the gateway keeps of one server, shared by every bot session in it. */
export interface GuildMemory {
  readonly context: GuildIdContext;
  /** Its members by user id (up to `MEMBER_CACHE_LIMIT`). */
  readonly members: Map<string, MemberSource>;
  /** A server channel's type, if it's one (threads aren't in the list). */
  readonly channelType: (channelId: string) => 'text' | 'voice' | 'category' | undefined;
  /** A channel's slowmode, which is also its threads'. */
  readonly rateLimitOf: (channelId: string) => number;
}

/** The last messages seen, for `referenced_message` and `message_author_id`. Bounded. */
export class RecentMessages {
  private readonly messages = new Map<string, Message>();

  constructor(private readonly limit = 2_000) {}

  get(id: string): Message | undefined {
    return this.messages.get(id);
  }

  remember(message: Message): void {
    this.messages.delete(message.id);
    this.messages.set(message.id, message);
    if (this.messages.size > this.limit) {
      const oldest = this.messages.keys().next();
      if (oldest.done !== true) this.messages.delete(oldest.value);
    }
  }

  forget(id: string): void {
    this.messages.delete(id);
  }
}

export interface Translated {
  /** Discord's event name. */
  readonly name: string;
  /** In a DM with the bot (its intent is the `DIRECT_*` one, and there's no `guild_id`). */
  readonly private: boolean;
  /** The member it's about: a bot gets its own `GUILD_MEMBER_UPDATE` without the intent. */
  readonly about?: string | undefined;
  readonly data: unknown;
  /** `MESSAGE_CREATE`/`UPDATE`: `data` itself, for the `MESSAGE_CONTENT` filter. */
  readonly message?: ApiMessageEvent | undefined;
}

/** Where the event comes from. */
export interface EventOrigin {
  /** The guild of the `guild:{id}` channel. */
  readonly guildId: string;
  /** It's a DM of the bot's (not a server). */
  readonly private: boolean;
  /** The envelope's `visibleIn`: a thread's events carry their channel there. */
  readonly visibleIn?: unknown;
  /** The server's memory; null in a DM. */
  readonly memory: GuildMemory | null;
  readonly recent: RecentMessages;
}

/** The events that change what a bot sees of a server: the view is rebuilt and diffed. */
const STRUCTURE_EVENTS: ReadonlySet<string> = new Set([
  GatewayEvent.GUILD_UPDATE,
  GatewayEvent.GUILD_EMOJIS_UPDATE,
  GatewayEvent.GUILD_STICKERS_UPDATE,
  GatewayEvent.GUILD_ROLE_CREATE,
  GatewayEvent.GUILD_ROLE_UPDATE,
  GatewayEvent.GUILD_ROLE_DELETE,
  GatewayEvent.CHANNEL_CREATE,
  GatewayEvent.CHANNEL_UPDATE,
  GatewayEvent.CHANNEL_DELETE,
]);

function memberSourceOf(member: GuildMember): MemberSource {
  return {
    user: member.user,
    roleIds: member.roleIds,
    nickname: member.nickname,
    joinedAt: member.joinedAt,
    communicationDisabledUntil: member.communicationDisabledUntil ?? null,
  };
}

function channelTypeOf(message: Message, origin: EventOrigin): KlangChannelType {
  if (origin.private) return 'dm';
  // A thread's events carry the thread as `channelId` and its channel in the envelope.
  if (typeof origin.visibleIn === 'string' && origin.visibleIn !== message.channelId) {
    return 'thread';
  }
  const type = origin.memory?.channelType(message.channelId);
  return type === 'voice' ? 'voice' : 'text';
}

function messageEvent(name: string, message: Message, origin: EventOrigin): Translated | null {
  if (!isVisibleToBots(message)) return null;
  const memory = origin.memory;
  const mentions = message.mentionUserIds.flatMap((id): UserSource[] => {
    const member = memory?.members.get(id);
    if (member !== undefined) return [member.user];
    return message.author?.id === id ? [message.author] : [];
  });
  const referencedMessage =
    message.type === 'reply' && message.replyToId !== null
      ? (origin.recent.get(message.replyToId) ?? null)
      : undefined;
  const event = toApiMessageEvent(message, {
    private: origin.private,
    channelType: channelTypeOf(message, origin),
    context: memory?.context,
    members: memory?.members,
    mentions,
    referencedMessage,
  });
  origin.recent.remember(message);
  return { name, private: origin.private, data: event, message: event };
}

function placeOf(data: { guildId: string; channelId: string }, origin: EventOrigin): EventPlace {
  return { guildId: data.guildId, channelId: data.channelId, private: origin.private };
}

/**
 * The dispatch for one Klang event, `'rebuild'` if it changes the server's structure, or null if
 * bots don't get it (settings, presence, typing, voice, calls…: docs/03, the bot gateway). A few
 * are several of Discord's (a vote that changes answers: a `MESSAGE_POLL_VOTE_REMOVE` and an
 * `_ADD`), in the order they go.
 */
export function translateGuildEvent(
  event: string,
  data: unknown,
  origin: EventOrigin,
): Translated | readonly Translated[] | 'rebuild' | null {
  if (STRUCTURE_EVENTS.has(event)) return origin.private ? null : 'rebuild';
  const memory = origin.memory;

  switch (event) {
    case GatewayEvent.MESSAGE_CREATE:
    case GatewayEvent.MESSAGE_UPDATE:
      return messageEvent(event, data as Message, origin);

    case GatewayEvent.MESSAGE_DELETE: {
      const deleted = data as { id: string; channelId: string; guildId: string; purged?: boolean };
      origin.recent.forget(deleted.id);
      // An already deleted message (a tombstone) disappearing: the bot got its delete already.
      if (deleted.purged === true) return null;
      return {
        name: event,
        private: origin.private,
        data: toApiMessageDeleteEvent(placeOf(deleted, origin), deleted.id),
      };
    }

    case GatewayEvent.MESSAGE_DELETE_BULK: {
      const bulk = data as { ids: string[]; channelId: string; guildId: string };
      for (const id of bulk.ids) origin.recent.forget(id);
      return {
        name: event,
        private: origin.private,
        data: toApiMessageDeleteBulkEvent(placeOf(bulk, origin), bulk.ids),
      };
    }

    case GatewayEvent.MESSAGE_REACTION_ADD: {
      const reaction = data as {
        messageId: string;
        channelId: string;
        guildId: string;
        userId: string;
        emoji: string;
      };
      return {
        name: event,
        private: origin.private,
        data: toApiReactionAddEvent(placeOf(reaction, origin), {
          ...reaction,
          member: memory?.members.get(reaction.userId),
          context: memory?.context,
          messageAuthorId: origin.recent.get(reaction.messageId)?.author?.id ?? null,
        }),
      };
    }

    case GatewayEvent.MESSAGE_REACTION_REMOVE: {
      const reaction = data as {
        messageId: string;
        channelId: string;
        guildId: string;
        userId: string;
        emoji: string;
      };
      return {
        name: event,
        private: origin.private,
        data: toApiReactionRemoveEvent(placeOf(reaction, origin), reaction),
      };
    }

    case GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI: {
      const removal = data as {
        messageId: string;
        channelId: string;
        guildId: string;
        emoji: string;
      };
      return {
        name: event,
        private: origin.private,
        data: toApiReactionRemoveEmojiEvent(
          placeOf(removal, origin),
          removal.messageId,
          removal.emoji,
        ),
      };
    }

    case GatewayEvent.MESSAGE_REACTION_REMOVE_ALL: {
      const removal = data as { messageId: string; channelId: string; guildId: string };
      return {
        name: event,
        private: origin.private,
        data: toApiReactionRemoveAllEvent(placeOf(removal, origin), removal.messageId),
      };
    }

    case GatewayEvent.MESSAGE_POLL_VOTE_UPDATE: {
      // One per answer added or taken away (0.0.27, U12); the totals don't go to bots.
      const votes = toApiPollVoteEvents(data as PollVoteUpdatePayload, {
        private: origin.private,
      });
      if (votes.length === 0) return null;
      return votes.map((vote) => ({ name: vote.name, private: origin.private, data: vote.data }));
    }

    case GatewayEvent.CHANNEL_PINS_UPDATE: {
      // A message pinned or unpinned (0.0.27, U12): Discord's carries when the latest pin is.
      const pins = data as ChannelPinsUpdatePayload;
      return {
        name: event,
        private: origin.private,
        data: toApiChannelPinsUpdateEvent(placeOf(pins, origin), pins.pinnedAt),
      };
    }

    case GatewayEvent.GUILD_MEMBER_ADD:
    case GatewayEvent.GUILD_MEMBER_UPDATE: {
      if (memory === null) return null;
      const member = memberSourceOf(data as GuildMember);
      memory.members.set(member.user.id, member);
      return {
        name: event,
        private: false,
        about: member.user.id,
        data: toApiGuildMemberEvent(memory.context, member),
      };
    }

    case GatewayEvent.GUILD_MEMBER_REMOVE: {
      if (memory === null) return null;
      const { userId } = data as { userId: string };
      const member = memory.members.get(userId);
      memory.members.delete(userId);
      // Discord's carries the user: one not in memory (past `MEMBER_CACHE_LIMIT`) can't go.
      if (member === undefined) return null;
      return {
        name: event,
        private: false,
        about: userId,
        data: toApiGuildMemberRemoveEvent(origin.guildId, member.user),
      };
    }

    case GatewayEvent.GUILD_BAN_ADD:
    case GatewayEvent.GUILD_BAN_REMOVE: {
      // Only to whoever can ban (the API publishes it on their `user:{id}`, or on the server's
      // channel if `@everyone` can), with the banned user: they're no longer in memory. An
      // 0.0.24 API publishes it without them, and Discord's event can't go without a user.
      if (origin.private) return null;
      const ban = data as GuildBanPayload;
      if (ban.user === undefined) return null;
      return {
        name: event,
        private: false,
        data: toApiGuildBanEvent(origin.guildId, ban.user),
      };
    }

    case GatewayEvent.USER_PROFILE_UPDATE: {
      // Someone of the server changed their name or their face: their member, as Discord's.
      if (memory === null) return null;
      const profile = data as UserSource;
      const member = memory.members.get(profile.id);
      if (member === undefined) return null;
      const updated: MemberSource = {
        ...member,
        user: {
          ...member.user,
          username: profile.username,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          bannerUrl: profile.bannerUrl,
          accentColor: profile.accentColor,
          flags: profile.flags,
        },
      };
      memory.members.set(profile.id, updated);
      return {
        name: GatewayEvent.GUILD_MEMBER_UPDATE,
        private: false,
        about: profile.id,
        data: toApiGuildMemberEvent(memory.context, updated),
      };
    }

    case GatewayEvent.THREAD_CREATE:
    case GatewayEvent.THREAD_UPDATE: {
      if (memory === null) return null;
      const thread = data as Thread;
      return {
        name: event,
        private: false,
        data: toApiThread(thread, { rateLimitPerUser: memory.rateLimitOf(thread.parentId) }),
      };
    }

    case GatewayEvent.THREAD_DELETE: {
      if (memory === null) return null;
      return {
        name: event,
        private: false,
        data: toApiThreadDeleteEvent(data as { id: string; guildId: string; parentId: string }),
      };
    }

    case GatewayEvent.WEBHOOKS_UPDATE: {
      // A channel's webhooks changed (0.0.28, U6): only where, as in Discord. `GUILD_WEBHOOKS`.
      if (origin.private) return null;
      return {
        name: event,
        private: false,
        data: toApiWebhooksUpdateEvent(data as { guildId: string; channelId: string }),
      };
    }

    default:
      return null;
  }
}

/** Whether a translation is several dispatches (a vote's), not one. */
export function isTranslatedList(
  translated: Translated | readonly Translated[],
): translated is readonly Translated[] {
  return Array.isArray(translated);
}

/** Klang's AutoMod rule events and Discord's names for them (0.0.27, U12). */
const AUTOMOD_RULE_EVENTS: Readonly<Record<string, string>> = {
  [GatewayEvent.AUTOMOD_RULE_CREATE]: 'AUTO_MODERATION_RULE_CREATE',
  [GatewayEvent.AUTOMOD_RULE_UPDATE]: 'AUTO_MODERATION_RULE_UPDATE',
  [GatewayEvent.AUTOMOD_RULE_DELETE]: 'AUTO_MODERATION_RULE_DELETE',
};

/**
 * A rule created, changed or deleted, as Discord's `AUTO_MODERATION_RULE_*` (the whole rule, the
 * deleted one too), or null if it isn't an AutoMod rule event or the rule is one of Klang's own
 * types. They come on the bot's own channel, already only to bots that can manage the server.
 * Without the creator (a deleted account), the server's id goes in its place.
 */
export function translateAutomodRuleEvent(
  event: string,
  rule: AutomodRule,
  context: GuildIdContext,
): { readonly name: string; readonly data: unknown } | null {
  const name = AUTOMOD_RULE_EVENTS[event];
  if (name === undefined) return null;
  const data = toApiAutoModRule({ ...context, ownerId: null }, rule);
  return data === null ? null : { name, data };
}

/**
 * Intents (docs/12, 3.3 and 12.5): what a bot asks for in its `IDENTIFY`, whether it may, and
 * which events and fields it then gets. Mandatory tests (docs/07): this filter is what keeps a
 * bot without `MESSAGE_CONTENT` from reading messages.
 */
import { ApiApplicationFlag, ApiChannelType } from './types.js';

export const ApiIntent = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_EXPRESSIONS: 1 << 3,
  GUILD_INTEGRATIONS: 1 << 4,
  GUILD_WEBHOOKS: 1 << 5,
  GUILD_INVITES: 1 << 6,
  GUILD_VOICE_STATES: 1 << 7,
  GUILD_PRESENCES: 1 << 8,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  GUILD_MESSAGE_TYPING: 1 << 11,
  DIRECT_MESSAGES: 1 << 12,
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  DIRECT_MESSAGE_TYPING: 1 << 14,
  MESSAGE_CONTENT: 1 << 15,
  GUILD_SCHEDULED_EVENTS: 1 << 16,
  AUTO_MODERATION_CONFIGURATION: 1 << 20,
  AUTO_MODERATION_EXECUTION: 1 << 21,
  GUILD_MESSAGE_POLLS: 1 << 24,
  DIRECT_MESSAGE_POLLS: 1 << 25,
} as const;

export type ApiIntentName = keyof typeof ApiIntent;

/** Every intent there is: any other bit closes with `4013`. */
export const ALL_INTENTS: number = Object.values(ApiIntent).reduce((all, bit) => all | bit, 0);

/** The privileged ones: switched on in the portal, or `4014`. */
export const PRIVILEGED_INTENTS: number =
  ApiIntent.GUILD_MEMBERS | ApiIntent.GUILD_PRESENCES | ApiIntent.MESSAGE_CONTENT;

/** The close codes of a wrong `intents` (the gateway's, docs/12, 4.4). */
export const INVALID_INTENTS = 4013;
export const DISALLOWED_INTENTS = 4014;

/**
 * Whether a bot may connect with these intents, given its application's flags: `4013` for a bit
 * that isn't an intent (or a negative or non-integer number), `4014` for a privileged one it
 * didn't switch on, and always for `GUILD_PRESENCES` (not offered yet: docs/12, 12.5). `null`
 * when it may.
 */
export function intentsProblem(
  intents: number,
  applicationFlags: number,
): typeof INVALID_INTENTS | typeof DISALLOWED_INTENTS | null {
  if (!Number.isSafeInteger(intents) || intents < 0 || (intents & ~ALL_INTENTS) !== 0) {
    return INVALID_INTENTS;
  }
  if ((intents & ApiIntent.GUILD_PRESENCES) !== 0) return DISALLOWED_INTENTS;
  if ((intents & ApiIntent.GUILD_MEMBERS) !== 0 && !hasGuildMembers(applicationFlags)) {
    return DISALLOWED_INTENTS;
  }
  if ((intents & ApiIntent.MESSAGE_CONTENT) !== 0 && !hasMessageContent(applicationFlags)) {
    return DISALLOWED_INTENTS;
  }
  return null;
}

/** Whether the application switched on `GUILD_MEMBERS` (in the portal or after a review). */
export function hasGuildMembers(applicationFlags: number): boolean {
  return (
    (applicationFlags &
      (ApiApplicationFlag.GATEWAY_GUILD_MEMBERS |
        ApiApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED)) !==
    0
  );
}

/** Whether the application switched on `MESSAGE_CONTENT`. */
export function hasMessageContent(applicationFlags: number): boolean {
  return (
    (applicationFlags &
      (ApiApplicationFlag.GATEWAY_MESSAGE_CONTENT |
        ApiApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED)) !==
    0
  );
}

/** The intent an event needs, in a server and in a DM. `null`: it always arrives. */
interface EventIntent {
  readonly guild: number | null;
  readonly dm: number | null;
}

const ALWAYS: EventIntent = { guild: null, dm: null };
const guildOnly = (intent: number): EventIntent => ({ guild: intent, dm: intent });

/**
 * Which intent each event the bot gateway can send needs (docs/12, 3.3 and appendix A). An
 * event that isn't here **isn't sent** (`receivesEvent` says no): the bot gateway only sends
 * what it knows how to filter.
 */
export const EVENT_INTENTS: Readonly<Record<string, EventIntent>> = {
  READY: ALWAYS,
  RESUMED: ALWAYS,
  USER_UPDATE: ALWAYS,
  INTERACTION_CREATE: ALWAYS,

  GUILD_CREATE: guildOnly(ApiIntent.GUILDS),
  GUILD_UPDATE: guildOnly(ApiIntent.GUILDS),
  GUILD_DELETE: guildOnly(ApiIntent.GUILDS),
  GUILD_ROLE_CREATE: guildOnly(ApiIntent.GUILDS),
  GUILD_ROLE_UPDATE: guildOnly(ApiIntent.GUILDS),
  GUILD_ROLE_DELETE: guildOnly(ApiIntent.GUILDS),
  CHANNEL_CREATE: guildOnly(ApiIntent.GUILDS),
  CHANNEL_UPDATE: guildOnly(ApiIntent.GUILDS),
  CHANNEL_DELETE: guildOnly(ApiIntent.GUILDS),
  THREAD_CREATE: guildOnly(ApiIntent.GUILDS),
  THREAD_UPDATE: guildOnly(ApiIntent.GUILDS),
  THREAD_DELETE: guildOnly(ApiIntent.GUILDS),
  THREAD_MEMBER_UPDATE: guildOnly(ApiIntent.GUILDS),
  // 0.0.28 (U6). Someone else's joins and leaves also need `GUILD_MEMBERS` (the gateway's
  // `threadMembersFor`), as in Discord; the bot's own, only `GUILDS`.
  THREAD_MEMBERS_UPDATE: guildOnly(ApiIntent.GUILDS),
  THREAD_LIST_SYNC: guildOnly(ApiIntent.GUILDS),
  CHANNEL_PINS_UPDATE: { guild: ApiIntent.GUILDS, dm: ApiIntent.DIRECT_MESSAGES },

  GUILD_MEMBER_ADD: guildOnly(ApiIntent.GUILD_MEMBERS),
  GUILD_MEMBER_UPDATE: guildOnly(ApiIntent.GUILD_MEMBERS),
  GUILD_MEMBER_REMOVE: guildOnly(ApiIntent.GUILD_MEMBERS),

  GUILD_BAN_ADD: guildOnly(ApiIntent.GUILD_MODERATION),
  GUILD_BAN_REMOVE: guildOnly(ApiIntent.GUILD_MODERATION),
  // 0.0.28 (U6): only to bots that can read the log (`VIEW_AUDIT_LOG`), which the API decides.
  GUILD_AUDIT_LOG_ENTRY_CREATE: guildOnly(ApiIntent.GUILD_MODERATION),
  GUILD_EMOJIS_UPDATE: guildOnly(ApiIntent.GUILD_EXPRESSIONS),
  GUILD_STICKERS_UPDATE: guildOnly(ApiIntent.GUILD_EXPRESSIONS),
  WEBHOOKS_UPDATE: guildOnly(ApiIntent.GUILD_WEBHOOKS),
  INVITE_CREATE: guildOnly(ApiIntent.GUILD_INVITES),
  INVITE_DELETE: guildOnly(ApiIntent.GUILD_INVITES),
  VOICE_STATE_UPDATE: guildOnly(ApiIntent.GUILD_VOICE_STATES),

  MESSAGE_CREATE: { guild: ApiIntent.GUILD_MESSAGES, dm: ApiIntent.DIRECT_MESSAGES },
  MESSAGE_UPDATE: { guild: ApiIntent.GUILD_MESSAGES, dm: ApiIntent.DIRECT_MESSAGES },
  MESSAGE_DELETE: { guild: ApiIntent.GUILD_MESSAGES, dm: ApiIntent.DIRECT_MESSAGES },
  MESSAGE_DELETE_BULK: { guild: ApiIntent.GUILD_MESSAGES, dm: ApiIntent.DIRECT_MESSAGES },
  MESSAGE_REACTION_ADD: reactions(),
  MESSAGE_REACTION_REMOVE: reactions(),
  MESSAGE_REACTION_REMOVE_ALL: reactions(),
  MESSAGE_REACTION_REMOVE_EMOJI: reactions(),
  TYPING_START: { guild: ApiIntent.GUILD_MESSAGE_TYPING, dm: ApiIntent.DIRECT_MESSAGE_TYPING },
  MESSAGE_POLL_VOTE_ADD: polls(),
  MESSAGE_POLL_VOTE_REMOVE: polls(),

  // AutoMod (0.0.27, U12): only to bots that can manage the server (the API sends them there).
  AUTO_MODERATION_RULE_CREATE: guildOnly(ApiIntent.AUTO_MODERATION_CONFIGURATION),
  AUTO_MODERATION_RULE_UPDATE: guildOnly(ApiIntent.AUTO_MODERATION_CONFIGURATION),
  AUTO_MODERATION_RULE_DELETE: guildOnly(ApiIntent.AUTO_MODERATION_CONFIGURATION),
  AUTO_MODERATION_ACTION_EXECUTION: guildOnly(ApiIntent.AUTO_MODERATION_EXECUTION),
};

function reactions(): EventIntent {
  return { guild: ApiIntent.GUILD_MESSAGE_REACTIONS, dm: ApiIntent.DIRECT_MESSAGE_REACTIONS };
}

function polls(): EventIntent {
  return { guild: ApiIntent.GUILD_MESSAGE_POLLS, dm: ApiIntent.DIRECT_MESSAGE_POLLS };
}

export interface EventScope {
  /** It happened in a DM with the bot (not in a server). */
  readonly private?: boolean | undefined;
  /**
   * It's about the bot itself: its own `GUILD_MEMBER_UPDATE` arrives without `GUILD_MEMBERS`,
   * as in Discord, so a bot sees its own roles change.
   */
  readonly self?: boolean | undefined;
}

/** Whether a bot with these intents gets this event. Unknown events, never. */
export function receivesEvent(intents: number, event: string, scope: EventScope = {}): boolean {
  if (event === 'GUILD_MEMBER_UPDATE' && scope.self === true) return true;
  const needed = Object.hasOwn(EVENT_INTENTS, event) ? EVENT_INTENTS[event] : undefined;
  if (needed === undefined) return false;
  const intent = scope.private === true ? needed.dm : needed.guild;
  return intent === null || (intents & intent) !== 0;
}

// --- MESSAGE_CONTENT ----------------------------------------------------------------------

/** The part of a message the filter looks at and empties. */
export interface ContentFields {
  author: { id: string };
  channel_type?: number;
  guild_id?: string;
  content: string;
  embeds: unknown[];
  attachments: unknown[];
  components?: unknown[];
  poll?: unknown;
  sticker_items?: unknown[];
  mentions: readonly { id: string }[];
  referenced_message?: ContentFields | null;
}

export interface ContentReader {
  readonly intents: number;
  /** The bot's compatible id (the converted message carries compatible ids). */
  readonly botId: string;
  /** The message is in a DM with the bot. */
  readonly private: boolean;
}

/**
 * Whether a bot reads a message's content (docs/12, 12.5): with `MESSAGE_CONTENT`, always;
 * without it, only in its DMs, in its own messages and in those that mention it. The same in
 * the gateway and in the REST.
 */
export function readsContent(
  reader: ContentReader,
  message: Pick<ContentFields, 'author' | 'mentions'>,
): boolean {
  if ((reader.intents & ApiIntent.MESSAGE_CONTENT) !== 0) return true;
  if (reader.private) return true;
  if (message.author.id === reader.botId) return true;
  return message.mentions.some((user) => user.id === reader.botId);
}

/**
 * A converted message as this bot may see it: the same object if it reads the content, or a
 * copy with `content`, `embeds`, `attachments`, `components`, `poll` and `sticker_items`
 * emptied (as Discord does). The message it replies to goes through the same rule on its own.
 * The original is never touched: the gateway serializes each variant once and shares it.
 */
export function filterMessageContent<T extends ContentFields>(
  reader: ContentReader,
  message: T,
): T {
  const referenced = message.referenced_message;
  const reads = readsContent(reader, message);
  if (referenced === undefined || referenced === null) {
    return reads ? message : withoutContent(message);
  }
  const filtered = filterMessageContent(reader, referenced);
  if (reads && filtered === referenced) return message;
  const out = reads ? { ...message } : withoutContent(message);
  out.referenced_message = filtered;
  return out;
}

/** A copy with the content fields emptied. */
function withoutContent<T extends ContentFields>(message: T): T {
  const out: T = { ...message, content: '', embeds: [], attachments: [] };
  if (message.components !== undefined) out.components = [];
  if (message.sticker_items !== undefined) out.sticker_items = [];
  if (message.poll !== undefined) delete out.poll;
  return out;
}

/** Whether a message event happened in a DM (its `channel_type`), for `ContentReader.private`. */
export function isPrivateChannelType(channelType: number | undefined): boolean {
  return channelType === ApiChannelType.DM || channelType === ApiChannelType.GROUP_DM;
}

// --- GUILD_MEMBERS in GUILD_CREATE ---------------------------------------------------------

/** Discord's default and range for `large_threshold`. */
export const DEFAULT_LARGE_THRESHOLD = 50;
export const MIN_LARGE_THRESHOLD = 50;
export const MAX_LARGE_THRESHOLD = 250;

/**
 * Which members go in a `GUILD_CREATE` (docs/12, 12.3): all of them if the bot has
 * `GUILD_MEMBERS` and the server isn't large, and only the bot itself otherwise. `large` is what
 * the payload says.
 */
export function guildCreateMembers(
  intents: number,
  memberCount: number,
  largeThreshold: number = DEFAULT_LARGE_THRESHOLD,
): { readonly members: 'all' | 'self'; readonly large: boolean } {
  const large = memberCount > largeThreshold;
  const all = !large && (intents & ApiIntent.GUILD_MEMBERS) !== 0;
  return { members: all ? 'all' : 'self', large };
}

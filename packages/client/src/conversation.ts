/**
 * A conversation's list, without React: how rows group, where the day changes, where "New"
 * goes, what's read when, who a message is from, what can be done to it and what the viewer
 * may do in the place. The web's message list (components/conversation.tsx) and the phone's
 * chat (apps/mobile/src/chat) paint the same list from here, so both read the same.
 *
 * The server decides every action (docs/04); this only hides what would be refused.
 */
import {
  MessageFlag,
  Permission,
  bypassesSlowmode,
  isTimedOutNow,
  isVerificationExempt,
  pendingVerification,
  threadPermissions,
  timestampOf,
  type FeatureLimit,
  type GuildMember,
  type GuildRole,
  type Message,
  type PendingVerification,
  type PublicUser,
  type Server,
  type ServerChannel,
} from '@klang/shared';

import { isPending } from './messages.js';
import { can, roleColor } from './servers.js';
import type { MentionCandidate } from './suggestions.js';

// --- Who a message is from ---

/**
 * The id of a pending interaction's row (a bot's command waiting for its answer): never a
 * snowflake, so nothing takes it as a message.
 */
export const INTERACTION_ROW_PREFIX = 'interaction:';

export function isInteractionRow(message: Pick<Message, 'id'>): boolean {
  return message.id.startsWith(INTERACTION_ROW_PREFIX);
}

/**
 * Whether a message carries "Ana used /dado" over it: a command's answer (interaction types 2
 * and 4). The answer to a pressed component (3) or a sent modal (5) also has
 * `interactionMetadata` (its `name` is a `customId`), and Discord paints no line for it.
 */
export function showsCommandUse(message: Pick<Message, 'interactionMetadata'>): boolean {
  const type = message.interactionMetadata?.type;
  return type !== undefined && type !== 3 && type !== 5;
}

export function isEphemeral(message: Pick<Message, 'flags'>): boolean {
  return (message.flags & MessageFlag.EPHEMERAL) !== 0;
}

/**
 * Who a message says it's from: a webhook's published name, or the person's (with their
 * nickname there, if `nicknameOf` knows it), or `fallback` for an account that no longer
 * exists. One place, so no list says "Deleted user" for a webhook.
 */
export function senderName(
  message: Pick<Message, 'author' | 'webhook'>,
  fallback: string,
  nicknameOf?: (userId: string) => string | null | undefined,
): string {
  if (message.webhook) return message.webhook.name;
  if (message.author) return nicknameOf?.(message.author.id) ?? message.author.displayName;
  return fallback;
}

/**
 * Whether two messages are from the same sender, for grouping them: the same person, or the
 * same webhook published with the same name and avatar. A webhook's never groups with a
 * person's, nor with a message whose author was deleted.
 */
export function sameSender(
  a: Pick<Message, 'author' | 'webhook'>,
  b: Pick<Message, 'author' | 'webhook'>,
): boolean {
  if (a.webhook || b.webhook) {
    const [one, other] = [a.webhook, b.webhook];
    if (!one || !other) return false;
    return one.id === other.id && one.name === other.name && one.avatarUrl === other.avatarUrl;
  }
  return a.author?.id === b.author?.id;
}

/**
 * Whether a message calls for the viewer: `@everyone`, them by name or one of their roles. Not
 * their own, nor a tombstone.
 */
export function mentionsViewer(
  message: Pick<
    Message,
    'author' | 'deletedAt' | 'mentionsEveryone' | 'mentionUserIds' | 'mentionRoleIds'
  >,
  meId: string | null,
  myRoles: readonly string[],
): boolean {
  if (message.author !== null && message.author.id === meId) return false;
  if (message.deletedAt !== null) return false;
  return (
    message.mentionsEveryone ||
    (meId !== null && message.mentionUserIds.includes(meId)) ||
    message.mentionRoleIds.some((id) => myRoles.includes(id))
  );
}

// --- How the list reads ---

/** Below this, two consecutive messages from the same author are grouped. */
export const GROUPING_WINDOW_MS = 5 * 60 * 1000;

/**
 * A message's day and instant, once per message: the list looks at them on every render for
 * each visible row (and when estimating, for all loaded ones), and creating two `Date`s per row
 * and frame was noticeable.
 */
const timesCache = new WeakMap<Message, { readonly day: string; readonly ms: number }>();

export function timeOf(message: Message): { readonly day: string; readonly ms: number } {
  let time = timesCache.get(message);
  if (!time) {
    const date = new Date(message.createdAt);
    time = { day: date.toDateString(), ms: date.getTime() };
    timesCache.set(message, time);
  }
  return time;
}

/** The notices that always break a group: the next message carries its header. */
const BREAKS_GROUP: ReadonlySet<Message['type']> = new Set([
  'call_started',
  'pin',
  'member_join',
  'automod_alert',
  'ticket_event',
  'thread_created',
  'poll_result',
]);

/**
 * How a row goes relative to the previous one (`messages` oldest first): after a day
 * separator, or grouped with it.
 */
export function layoutOf(
  messages: readonly Message[],
  index: number,
): { readonly newDay: boolean; readonly grouped: boolean } {
  const message = messages[index];
  const previous = messages[index - 1];
  if (!message) return { newDay: false, grouped: false };

  const newDay = previous === undefined || timeOf(previous).day !== timeOf(message).day;
  const grouped =
    !newDay &&
    message.replyToId === null &&
    // A command's answer (and the row that waits for it) says whose it is, as a reply does.
    !showsCommandUse(message) &&
    !isInteractionRow(message) &&
    !isInteractionRow(previous) &&
    // After a call's or a pin's row, the next message has its header.
    !BREAKS_GROUP.has(previous.type) &&
    // The same person, or the same webhook with the same name and face: never one with the
    // other (docs/02, incoming webhooks).
    sameSender(previous, message) &&
    timeOf(message).ms - timeOf(previous).ms < GROUPING_WINDOW_MS;
  return { newDay, grouped };
}

/**
 * Where "New" goes in `messages` (oldest first): the first message after `pointer` (the last
 * one read), or -1. Only if it really is the first unread: the one before it is loaded, or
 * there's nothing older (`hasOlder`).
 */
export function unreadDividerIndex(
  messages: readonly Message[],
  pointer: string | null,
  hasOlder: boolean,
): number {
  if (pointer === null) return -1;
  const after = BigInt(pointer);
  const index = messages.findIndex(
    (message) =>
      !isPending(message) &&
      !isInteractionRow(message) &&
      !isEphemeral(message) &&
      BigInt(message.id) > after,
  );
  if (index === -1 || (index === 0 && hasOlder)) return -1;
  return index;
}

/** What `readAckFor` decides on reaching the bottom of a conversation at the present. */
export interface ReadAck {
  /** Up to where it's read: the channel's latest, even if it isn't in the list. */
  readonly upTo: string;
  /**
   * The latest is yours, written from the text box: the API already took it as read when
   * saving it, and your sessions with its `MESSAGE_CREATE`. Nothing is asked.
   */
  readonly mineAlreadyRead: boolean;
  /** There was something unread before this: where "New" goes, if it's an entry. */
  readonly unreadFrom: string | null;
}

/**
 * Reading a conversation at its bottom (the web's conversation and the phone's chat do the
 * same). At the present it's read up to the channel's latest (`channelLast`), even if it isn't
 * in the list: a removed tombstone is still the channel's last message, and marking only
 * what's visible would leave the channel unread forever.
 *
 * Your own latest message, written here, isn't marked again: that would be a request (and a
 * `MESSAGE_ACK` to each session) for every message you write. The send's response can arrive
 * before its `MESSAGE_CREATE`, so it also holds for what was written since this app started
 * (`startedAt`), even if the store doesn't have it as read yet.
 */
export function readAckFor({
  last,
  channelLast,
  readHere,
  meId,
  startedAt,
}: {
  /** The last message loaded (confirmed, at the present). */
  readonly last: Message;
  readonly channelLast: string | null;
  /** The read pointer the store has for the channel. */
  readonly readHere: string | null;
  readonly meId: string | null;
  readonly startedAt: number;
}): ReadAck {
  const upTo =
    channelLast !== null && BigInt(channelLast) > BigInt(last.id) ? channelLast : last.id;
  const mineAlreadyRead =
    upTo === last.id &&
    meId !== null &&
    last.author?.id === meId &&
    (last.type === 'default' || last.type === 'reply') &&
    ((readHere !== null && BigInt(readHere) >= BigInt(upTo)) ||
      timestampOf(BigInt(last.id)) >= startedAt);
  const unreadFrom =
    readHere !== null && BigInt(readHere) < BigInt(upTo) && !mineAlreadyRead ? readHere : null;
  return { upTo, mineAlreadyRead, unreadFrom };
}

// --- What the viewer may do in the place ---

export interface ConversationPermissions {
  readonly canSend: boolean;
  readonly canAttach: boolean;
  readonly canReact: boolean;
  /** Delete other people's messages. */
  readonly canManage: boolean;
  /** Pin and unpin (PIN_MESSAGES; in DMs and groups, always). */
  readonly canPin: boolean;
  /**
   * The slowmode you have to wait in this channel, in seconds (docs/02). 0 or absent: there
   * isn't one, or you don't wait for it (you manage messages or the channel).
   */
  readonly slowmode?: number;
  /** If you're timed out in the server (docs/04), until when (ISO). */
  readonly timedOutUntil?: string | null;
  /**
   * What's missing to be able to write because of the server's verification level (docs/04),
   * if they could write without it: instead of the composer it says what and when.
   */
  readonly verification?: PendingVerification | null;
  /**
   * A feature limit of yours that takes this conversation away (docs/02, limiting features):
   * instead of the composer it says what and until when, with the way to the decision.
   */
  readonly featureLimit?: FeatureLimit | null;
}

/** In DMs and groups everything is allowed, pinning included: no roles limit it (docs/04). */
export const PRIVATE_PERMISSIONS: ConversationPermissions = {
  canSend: true,
  canAttach: true,
  canReact: true,
  canManage: false,
  canPin: true,
};

/**
 * What someone is missing to write in a server because of its verification level, or
 * `null` if nothing (no level, exempt or already meets it). Exempt: the owner, whoever has
 * `ADMINISTRATOR` and whoever has any role, as in the API.
 */
export function pendingServerVerification(
  server: Server | null | undefined,
  user: PublicUser | null | undefined,
  now: number = Date.now(),
): PendingVerification | null {
  if (!server || !user || server.verificationLevel === 'none') return null;
  const exempt = isVerificationExempt({
    isOwner: server.ownerId === user.id,
    roles: server.me.roleIds.length,
    permissions: BigInt(server.permissions),
  });
  if (exempt) return null;
  return pendingVerification(
    {
      level: server.verificationLevel,
      anonymous: user.isAnonymous,
      emailVerified: user.emailVerified,
      accountCreatedAt: Date.parse(user.createdAt),
      memberSince: Date.parse(server.me.joinedAt),
    },
    now,
  );
}

/**
 * What a server channel's conversation lets you do, from the channel's computed permissions
 * (docs/04). With `thread`, for a thread of this channel: the same permissions except writing,
 * which comes from `SEND_MESSAGES_IN_THREADS` (and `MANAGE_THREADS` if it's locked), as the
 * API decides it. `serverVerification` is `pendingServerVerification` for the server: it only
 * counts where you could write without it, and takes away writing, attaching and reacting.
 */
export function serverChannelPermissions({
  server,
  channel,
  thread,
  serverVerification,
}: {
  readonly server: Server | null;
  readonly channel: ServerChannel | null;
  readonly thread?: { readonly locked: boolean } | undefined;
  readonly serverVerification: PendingVerification | null;
}): ConversationPermissions {
  // The channel's slowmode, if you have to wait for it (docs/02): whoever manages messages or
  // the channel doesn't wait. And if you're timed out (docs/04): until when, to tell you.
  const slowmode =
    channel && !bypassesSlowmode(BigInt(channel.permissions)) ? (channel.rateLimitPerUser ?? 0) : 0;
  const timedOut = server?.me.communicationDisabledUntil ?? null;
  const couldWrite =
    channel !== null &&
    can(
      (thread === undefined
        ? BigInt(channel.permissions)
        : threadPermissions(BigInt(channel.permissions), thread)
      ).toString(),
      Permission.SEND_MESSAGES,
    );
  const verification = couldWrite ? serverVerification : null;
  const noLevel = verification === null;
  return {
    canSend: couldWrite && noLevel,
    canAttach: can(channel?.permissions, Permission.ATTACH_FILES) && noLevel,
    canReact: can(channel?.permissions, Permission.ADD_REACTIONS) && serverVerification === null,
    canManage: can(channel?.permissions, Permission.MANAGE_MESSAGES),
    canPin: can(channel?.permissions, Permission.PIN_MESSAGES),
    slowmode,
    timedOutUntil: isTimedOutNow(timedOut) ? timedOut : null,
    verification,
  };
}

// --- What can be done to a message ---

/** Each action of a message's menu, and whether it's offered. */
export interface MessageActions {
  /** Whether the message has a menu at all: not while pending, nor ephemeral, nor a tombstone. */
  readonly menu: boolean;
  readonly react: boolean;
  /** Who has reacted: only if there's any. */
  readonly viewReactions: boolean;
  /** Your own, if it's text you wrote (a poll or a panel isn't edited, docs/02). */
  readonly edit: boolean;
  /** Removing the link previews: the author or whoever manages messages, if there are any. */
  readonly removeEmbeds: boolean;
  /** Only what someone has written gets pinned (docs/02, pins): a panel, no. */
  readonly pin: boolean;
  /** Saving it for yourself, in any conversation. */
  readonly save: boolean;
  readonly copyText: boolean;
  /** Unread from here, in all your sessions (docs/02, `read_states`). */
  readonly markUnread: boolean;
  /** Removing everyone's reactions is for whoever manages messages (docs/04). */
  readonly removeReactions: boolean;
  /** Yours, or anyone's with `MANAGE_MESSAGES`. */
  readonly delete: boolean;
  /** Someone else's (a webhook's too: there's just nobody to block). */
  readonly report: boolean;
}

/** What can be done to a message, for whoever looks at it with these permissions. */
export function messageActions(
  message: Message,
  {
    isMine,
    canManage,
    canPin,
    canReact,
  }: {
    readonly isMine: boolean;
    readonly canManage: boolean;
    readonly canPin: boolean;
    readonly canReact: boolean;
  },
): MessageActions {
  const pending = isPending(message);
  const alive = message.deletedAt === null;
  const deletable = isMine || canManage;
  const panel = message.type === 'role_panel' || message.type === 'ticket_panel';
  return {
    menu: !pending && !isEphemeral(message) && alive,
    react: canReact && alive && !pending,
    viewReactions: message.reactions.length > 0 && alive,
    edit: isMine && !message.poll && !panel,
    removeEmbeds: deletable && (message.embeds?.length ?? 0) > 0,
    pin: canPin && !panel,
    save: alive,
    copyText: message.content !== '',
    markUnread: !pending,
    removeReactions: canManage && alive && message.reactions.length > 0,
    delete: deletable,
    report: !isMine && (message.author !== null || message.webhook !== undefined),
  };
}

// --- Who can be mentioned ---

/** How many people a mention search suggests at most. */
export const MAX_SUGGESTED_PEOPLE = 8;

function startsWithQuery(query: string): (text: string | null | undefined) => boolean {
  const q = query.toLowerCase();
  return (text) => text?.toLowerCase().startsWith(q) ?? false;
}

/**
 * Who can be mentioned in a server's channel: people first (the loaded members and, completing
 * them, the ones the gateway found), then the roles that allow it (all of them with
 * `MENTION_EVERYONE`) and `@everyone` with that permission. The server checks it again when the
 * message arrives (docs/04).
 */
export function serverMentionCandidates({
  query,
  roles,
  members,
  canMentionEveryone,
  everyoneDetail,
  live = (user) => user,
}: {
  readonly query: string;
  readonly roles: readonly GuildRole[];
  /** The loaded ones and then the gateway's search: a later copy of someone wins (it's newer). */
  readonly members: Iterable<GuildMember>;
  readonly canMentionEveryone: boolean;
  /** "Notifies everyone in the server", in the reader's language. */
  readonly everyoneDetail: string;
  /** The person's current profile over the member's copy (`liveProfile`). */
  readonly live?: (user: GuildMember['user']) => GuildMember['user'];
}): MentionCandidate[] {
  const startsWith = startsWithQuery(query);
  const fromRoles: MentionCandidate[] = roles
    .filter((r) => !r.isEveryone && (r.mentionable || canMentionEveryone) && startsWith(r.name))
    .map((r) => ({ kind: 'role', id: r.id, name: r.name, color: r.color || null }));
  const everyone: MentionCandidate[] =
    canMentionEveryone && startsWith('everyone')
      ? [{ kind: 'everyone', id: 'everyone', name: 'everyone', detail: everyoneDetail }]
      : [];

  const byId = new Map<string, GuildMember>();
  for (const member of members) {
    byId.set(member.user.id, { ...member, user: live(member.user) });
  }
  const people: MentionCandidate[] = [...byId.values()]
    .filter(
      (m) =>
        startsWith(m.nickname) || startsWith(m.user.displayName) || startsWith(m.user.username),
    )
    .slice(0, MAX_SUGGESTED_PEOPLE)
    .map((m) => ({
      kind: 'user',
      id: m.user.id,
      name: m.nickname ?? m.user.displayName,
      detail: m.user.username,
      avatarUrl: m.avatarUrl ?? m.user.avatarUrl,
      accentColor: m.user.accentColor,
      color: roleColor(roles, m.roleIds),
      ...(m.user.bot === true ? { bot: true } : {}),
    }));

  return [...people, ...fromRoles, ...everyone];
}

/** Who can be mentioned in a DM or a group: the people in it. */
export function privateMentionCandidates(
  recipients: readonly PublicUser[],
  query: string,
): MentionCandidate[] {
  const startsWith = startsWithQuery(query);
  return recipients
    .filter((p) => startsWith(p.displayName) || startsWith(p.username))
    .map((p) => ({
      kind: 'user',
      id: p.id,
      name: p.displayName,
      detail: p.username,
      avatarUrl: p.avatarUrl,
      accentColor: p.accentColor,
      ...(p.bot === true ? { bot: true } : {}),
    }));
}

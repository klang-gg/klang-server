/**
 * Real-time state, in Zustand.
 *
 * Here lives what arrives through the gateway and changes by itself. What's requested from the
 * API and doesn't change on its own stays in TanStack Query: each thing in its place.
 *
 * Components subscribe with a fine selector: a new message can't repaint the conversation
 * list.
 */
import {
  FRIEND_PRESENCE_PATH,
  SEED_PRESENCE_PATH,
  guildPresencePath,
  mostVisiblePresence,
  presencePathKey,
  withLivePresence,
  withPathPresence,
  withoutPresencePath,
  type GuildMembersChunkPayload,
  type PathPresence,
  type PresencePaths,
  type ReadyPayload,
} from '@klang/protocol';
import {
  untilToMillis,
  liveCustomStatus,
  sameProfile,
  profileOf,
  isMutedNow,
  mentionClaimsYou,
  type MuteScope,
  type GuildNotificationLevel,
  type NotificationLevel,
  type PinnedConversation,
  type Mute,
  type Activity,
  type CustomStatus,
  type UserActivity,
  type UserCustomStatus,
  type Call,
  type GuildMember,
  type GuildProfileFields,
  type ServerOverture,
  type ServerEmoji,
  type ServerSticker,
  type Message,
  type PublicProfile,
  type PresenceStatus,
  type PublicUser,
  type Relationship,
  type Server,
  type ServerChannel,
  type ServerMeta,
  type ChannelTicket,
  type Thread,
  type ThreadMemberUpdatePayload,
  type UserSettingsPayload,
  type UserStatus,
  type VoiceState,
  type VoiceStateEvent,
} from '@klang/shared';
import { useMemo } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { createExpiryScheduler, nextExpiryAfter } from './custom-status.js';
import {
  applyRailOrder,
  newestFirst,
  lastActivityOf,
  orderWithPinned,
  type DmListOrder,
} from './sidebar-order.js';
import {
  followedThreadsIn,
  threadsFromReady,
  withThread,
  withThreadMessage,
  type ThreadsState,
} from './threads.js';
import { withMachineVoiceDevices } from './voice-devices.js';

export type GatewayStatus = 'disconnected' | 'connecting' | 'resuming' | 'reconnecting' | 'ready';

export interface PrivateChannel {
  readonly guildId: string;
  readonly channelId: string;
  readonly type: 'dm' | 'group';
  readonly name: string | null;
  readonly iconUrl: string | null;
  /** Only groups have an owner, and it can be left without one if they leave. */
  readonly ownerId: string | null;
  readonly recipients: readonly PublicUser[];
  readonly lastMessageId?: string | null;
  /**
   * Klang 0.0.28 (R2, docs/03 "Solicitudes de mensaje"): only in a DM, since when it's in your
   * message requests (ISO), or null/missing, in your list. While it's set, the DM is out of the
   * list, the rail, the counters, the sound and the notifications: it's in Requests.
   */
  readonly requestSince?: string | null;
}

/** Whether a conversation is in your message requests (R2) and not in your list. */
export function inRequests(
  channel: Pick<PrivateChannel, 'type' | 'requestSince'> | null | undefined,
): boolean {
  return channel?.type === 'dm' && channel.requestSince != null;
}

/**
 * How far this person has read in a channel, and how many times they've been mentioned since
 * then. The counter is kept by the server and arrives in the `READY`; from there it's added up
 * here with each message that mentions them and reset to zero when reading.
 */
export interface ReadState {
  readonly lastReadMessageId: string | null;
  readonly mentionCount: number;
}

/**
 * A channel read up to a message in one of your sessions (`MESSAGE_ACK`). With `manual`, it was
 * marked unread (docs/03): `messageId` is the new pointer, behind, and `mentionCount` the
 * recomputed counter.
 */
export interface RemoteRead {
  readonly channelId: string;
  readonly messageId: string;
  readonly manual?: true | undefined;
  readonly mentionCount?: number | undefined;
}

/**
 * How a channel's read state ends up on learning you've read up to `messageId` in one of your
 * sessions (`MESSAGE_ACK`), or `null` if nothing changes.
 *
 * What's read only moves forward, as in the database (`greatest`). The mentions turn off if
 * what's read reaches the last message this session knows (or it knows none): everything there
 * was has been seen. If this session already has a newer one, they're left as they are,
 * because they may be from that one: it's the echo of your own read arriving after a new
 * mention, or the other session hadn't received it yet when reading. If you really read it,
 * its own ack turns them off.
 *
 * The echo of what this same session has just marked (`onRead`) changes nothing: it returns
 * null and nothing repaints.
 */
export function readStateAfterAck(
  previous: ReadState | undefined,
  last: string | null | undefined,
  messageId: string,
): ReadState | null {
  const alreadyRead = previous?.lastReadMessageId ?? null;
  const lastReadMessageId =
    alreadyRead !== null && BigInt(alreadyRead) >= BigInt(messageId) ? alreadyRead : messageId;
  const allSeen = last == null || BigInt(last) <= BigInt(lastReadMessageId);
  const mentionCount = allSeen ? 0 : (previous?.mentionCount ?? 0);
  if (previous?.lastReadMessageId === lastReadMessageId && previous.mentionCount === mentionCount) {
    return null;
  }
  return { lastReadMessageId, mentionCount };
}

/**
 * The marks without that channel's (`unreadMarks`), or the same object if it had none: so
 * that nothing that reads them repaints for nothing.
 */
function withoutMark(
  marks: Readonly<Record<string, string>>,
  channelId: string,
): Readonly<Record<string, string>> {
  if (!(channelId in marks)) return marks;
  const { [channelId]: _released, ...rest } = marks;
  return rest;
}

/** Who's typing and until when that data is valid. */
export interface TypingEntry {
  readonly userId: string;
  readonly until: number;
}

/**
 * How long each "is typing" notice is valid (docs/01).
 *
 * Whoever types notifies at most every 5 s (`TYPING_REPEAT_MS` in the conversation); the extra
 * second and a half covers the network delay and the gap between keys. With more margin the
 * notice stays on long after stopping; with less, it flickers.
 */
export const TYPING_TTL_MS = 6_500;

/**
 * Stable reference for "nobody is typing". A selector that returns a new `[]` on each call makes
 * Zustand believe the state has changed: React enters a render loop and ends up bringing the
 * screen down with "Maximum update depth exceeded".
 */
const NOBODY_TYPING: readonly string[] = [];

/**
 * Who is typing in a channel now, in the order they started (docs/08, typing in
 * lists). Without you (your own "typing" is never shown), without whoever you have
 * blocked and without what has expired. It's the same inside the conversation and in the row
 * of the lists.
 */
export function whoIsTyping(
  entries: readonly TypingEntry[] | undefined,
  me: string | undefined,
  relationships: readonly Relationship[],
  now: number,
): readonly string[] {
  if (entries === undefined || entries.length === 0) return NOBODY_TYPING;
  const typists = entries.flatMap((entry) =>
    entry.until > now &&
    entry.userId !== me &&
    !relationships.some(
      (relationship) => relationship.type === 'blocked' && relationship.user.id === entry.userId,
    )
      ? [entry.userId]
      : [],
  );
  return typists.length === 0 ? NOBODY_TYPING : typists;
}

/**
 * The "is typing" notices without the expired ones. The channels that don't change keep their
 * list (and without any change, the same object): whoever looks at another channel doesn't
 * repaint.
 */
export function withoutExpiredTyping(
  typing: Readonly<Record<string, readonly TypingEntry[]>>,
  now: number,
): Readonly<Record<string, readonly TypingEntry[]>> {
  const anyExpires = Object.values(typing).some((entries) =>
    entries.some((entry) => entry.until <= now),
  );
  if (!anyExpires) return typing;
  return Object.fromEntries(
    Object.entries(typing).flatMap(([channel, entries]) => {
      const current = entries.filter((entry) => entry.until > now);
      if (current.length === 0) return [];
      return [[channel, current.length === entries.length ? entries : current]];
    }),
  );
}

/**
 * The mutes part of the store's data, named so that functions can ask for just it (a
 * `Pick<GatewayState, '…'>` with string keys wouldn't follow a rename of these fields).
 */
export interface MuteState {
  /**
   * What you have muted (docs/03, muting), until when in milliseconds (`Infinity`: until
   * you turn it back on). Per guild (a server, a DM or a group) and per server channel. Apart
   * from the rest for the same reason as the last messages: each row looks at its own with a
   * boolean and muting something repaints no whole list. What expires goes away by itself
   * (`scheduleExpiry`).
   */
  readonly mutedGuilds: Readonly<Record<string, number>>;
  /** Per server channel and, since 0.0.24, per category (it covers its channels). */
  readonly mutedChannels: Readonly<Record<string, number>>;
}

/** The notification levels part of the store's data (same reason as `MuteState`). */
export interface NotificationLevelsState {
  /**
   * Your notification level in each server where it isn't the default "only mentions"
   * (docs/03, notification level; Klang 0.0.24). A server that isn't here is "only mentions".
   */
  readonly notificationLevels: Readonly<Record<string, NotificationLevel>>;
}

/** The pinned-conversations part of the store's data (same reason as `MuteState`). */
export interface PinnedConversationsState {
  /**
   * The DMs and groups you have pinned at the top of the list (docs/03, pinned
   * conversations): since when, in milliseconds, per guild. Apart from the conversations for
   * the same reason as the mutes: each row looks at its own with a boolean, and pinning one
   * only repaints its row and the list order.
   */
  readonly pinnedConversations: Readonly<Record<string, number>>;
}

/** The store's data (without the actions). */
interface GatewayData
  extends MuteState, PinnedConversationsState, NotificationLevelsState, ThreadsState {
  readonly status: GatewayStatus;
  readonly user: PublicUser | null;
  readonly settings: UserSettingsPayload | null;
  readonly relationships: readonly Relationship[];
  readonly privateChannels: PrivateChannel[];
  /** Per channel: how far it's been read. */
  readonly readStates: Readonly<Record<string, ReadState>>;
  /**
   * Per channel: marked unread by hand ("Mark unread", here or in another session), with
   * its pointer. While it's here, the open conversation doesn't read it again on its own, as in
   * Discord: it stays unread until you leave and come back, scroll to the bottom or write
   * (the web's `conversation.tsx`). It's also where its "New" divider goes. Reading it (here or in
   * another session) or writing in it removes it.
   */
  readonly unreadMarks: Readonly<Record<string, string>>;
  /**
   * Per person: whether they're connected **now**.
   *
   * It lives apart from the user because it changes a hundred times more often than their
   * name or avatar, and because the same person appears in several places at once: if the
   * status lived inside each copy, they'd all have to be looked for.
   */
  readonly presences: Readonly<Record<string, PresenceStatus>>;
  /**
   * Per person: what they're playing now (only those who play). Apart from the presences for
   * the same reason they're apart from the user: each row subscribes to its own, and someone
   * opening a game repaints no whole list.
   */
  readonly activities: Readonly<Record<string, Activity>>;
  /**
   * Per person (never yourself): what each path says of them (Klang 0.0.28, R6; docs/03, who sees your status). The gateway announces a presence by paths (each guild's channel, the friend's
   * channel) and each one carries what that path may see, so the same person can be `online` on
   * one and `offline` on another. What's shown (`presences`, `activities`) is the most visible
   * of them (`mostVisiblePresence`), kept up to date here so every row keeps its fine selector.
   */
  readonly presencePaths: Readonly<Record<string, PresencePaths>>;
  /**
   * Your own custom status (Klang 0.0.28, P1): your presence isn't a path. From your user (the
   * `READY`'s and each `USER_UPDATE`) and your own presences, which carry it even while invisible.
   */
  readonly ownCustomStatus: CustomStatus | null;
  /**
   * The clock custom statuses are hidden by (custom-status.ts): it only moves when one of them
   * expires, with a single timer, so a status disappears at its time without a timer per row.
   */
  readonly customStatusNow: number;
  /**
   * Per person: their current profile (name, avatar, banner, bio, color, badges), if it has
   * changed since their copies were loaded.
   *
   * Apart for the same reason as the presence: the same person shows in many places at once
   * —their messages, several member lists, the friends one—, and each keeps a copy from the
   * moment it loaded it. Instead of looking for them all, each place that paints them
   * subscribes to this entry (`useProfile`) and puts it over its copy: a change repaints that
   * person's rows and nothing else. It's fed by their `USER_PROFILE_UPDATE`, your
   * `USER_UPDATE` and the `READY` (docs/03).
   */
  readonly profiles: Readonly<Record<string, PublicProfile>>;
  /** Per channel: who's typing right now. */
  readonly typing: Readonly<Record<string, readonly TypingEntry[]>>;
  /**
   * The servers, each as this person sees it: only their visible channels, with their
   * permissions already resolved. They're replaced whole with each `GUILD_CREATE`.
   */
  readonly servers: readonly Server[];
  /**
   * The last message of each server channel.
   *
   * Apart from the servers on purpose: it changes with every message, and if it lived inside
   * them, every message would repaint the whole rail and channel list.
   */
  readonly lastMessages: Readonly<Record<string, string>>;
  /** Per server and person: the members loaded with `REQUEST_MEMBERS`. */
  readonly members: Readonly<Record<string, Readonly<Record<string, GuildMember>>>>;
  /**
   * Per server and person: who's in which voice channel. Apart from the servers for the same
   * reason as the last messages: it changes often and mustn't repaint everything.
   */
  readonly voiceStates: Readonly<Record<string, Readonly<Record<string, VoiceState>>>>;
  /** Per server: where to keep requesting members from, or null if they're all here. */
  readonly membersCursor: Readonly<Record<string, string | null>>;
  /** Per channel: the calls in progress in my DMs and groups, with who they're ringing. */
  readonly calls: Readonly<Record<string, Call>>;
  /**
   * Per channel: its ticket, in the server channels that are one (docs/02, tickets): its
   * number, its state and who handles it. It arrives inside the channel with each server view
   * (`READY`, `GUILD_CREATE`), and who handles it changes with `CHANNEL_TICKET_UPDATE` without
   * rebuilding it. Apart from the servers for the same reason as the last messages: claiming
   * or handing over a ticket repaints its list row and nothing else. **The list reads from
   * here**, not from `channel.ticket`, which stays as it came in the last view.
   */
  readonly channelTickets: Readonly<Record<string, ChannelTicket>>;
}

interface GatewayState extends GatewayData {
  setStatus: (status: GatewayStatus) => void;
  /**
   * A conversation pinned (`since`, in milliseconds) or unpinned (`null`): the one you've just
   * picked, at once, or the one that arrives from another session
   * (`USER_CONVERSATION_PIN_UPDATE`).
   */
  onConversationPin: (guildId: string, since: number | null) => void;
  /**
   * A mute set or removed (`until` null): the one you've just picked, at once, or the one that
   * arrives from another session (`USER_MUTE_UPDATE`).
   */
  onMute: (scope: MuteScope, id: string, until: number | null) => void;
  /**
   * Your notification level in a server: the one you've just picked, at once, or the one
   * that arrives from another session (`USER_NOTIFICATION_LEVEL_UPDATE`).
   */
  onNotificationLevel: (guildId: string, level: NotificationLevel) => void;
  onGuildCreate: (server: Server) => void;
  /**
   * Your rail's order: the one you've just dropped (at once, without waiting for the network)
   * or the one that arrives from another session (`USER_GUILD_POSITIONS_UPDATE`).
   */
  onGuildPositions: (guildIds: readonly string[]) => void;
  onGuildUpdate: (meta: ServerMeta) => void;
  /** The server's tier changed (a purchase, a non-payment, a cancellation). */
  onGuildTier: (
    guildId: string,
    tier: number,
    tierExpiresAt: string | null,
    /** Who gives it Tier 1 for life (Overture Pass), or null. */
    overture: ServerOverture | null,
  ) => void;
  /** A server's emojis, whole (`GUILD_EMOJIS_UPDATE`). */
  onGuildEmojis: (guildId: string, emojis: readonly ServerEmoji[]) => void;
  /** A server's stickers, whole (`GUILD_STICKERS_UPDATE`). */
  onGuildStickers: (guildId: string, stickers: readonly ServerSticker[]) => void;
  /** A voice channel's status (`VOICE_CHANNEL_STATUS_UPDATE`); `null`, without a status. */
  onVoiceChannelStatus: (guildId: string, channelId: string, status: string | null) => void;
  /** A channel's ticket, as it ended up when claimed or handed over (`CHANNEL_TICKET_UPDATE`). */
  onChannelTicket: (channelId: string, ticket: ChannelTicket) => void;
  onChannelAdded: (channel: ServerChannel) => void;
  onChannelsReordered: (
    guildId: string,
    items: readonly { id: string; position: number; parentId?: string | null }[],
  ) => void;
  onRolesReordered: (guildId: string, items: readonly { id: string; position: number }[]) => void;
  onGuildDelete: (guildId: string) => void;
  onMemberUpsert: (member: GuildMember, isJoin: boolean) => void;
  /**
   * My roles in a server, already changed (when pressing a role panel, or with my
   * GUILD_MEMBER_UPDATE): they're painted without waiting for the rebuilt view to arrive.
   */
  onOwnRoles: (guildId: string, roleIds: readonly string[]) => void;
  /**
   * My nickname in a server, already changed (docs/02, nicknames): its view's `me.nickname`,
   * with my GUILD_MEMBER_UPDATE or with the response of changing it. The same one repaints
   * nothing.
   */
  onOwnNickname: (guildId: string, nickname: string | null) => void;
  /**
   * Whether you allow DMs from a server's members (Klang 0.0.28, R3): its view's `me.allowDms`,
   * with `USER_GUILD_PRIVACY_UPDATE` or with the answer of changing it. The same repaints nothing.
   */
  onGuildPrivacy: (guildId: string, allowDms: boolean) => void;
  /**
   * My profile in a server (P3, 0.0.28), already changed: its view's `me`, with my
   * GUILD_MEMBER_UPDATE or with the response of changing it. A member without the fields (an
   * API from before 0.0.28) changes nothing; the same one repaints nothing.
   */
  onOwnGuildProfile: (guildId: string, member: GuildProfileFields) => void;
  onMemberRemove: (guildId: string, userId: string) => void;
  onMembersChunk: (chunk: GuildMembersChunkPayload) => void;
  onVoiceState: (event: VoiceStateEvent) => void;
  onCall: (call: Call) => void;
  onCallDelete: (channelId: string) => void;
  onServerMessage: (message: Message, mine: boolean, isMention: boolean) => void;
  onReady: (ready: ReadyPayload) => void;
  onUserUpdate: (user: PublicUser) => void;
  /** Another person's profile has changed (`USER_PROFILE_UPDATE`). */
  onProfile: (profile: PublicProfile) => void;
  onChannelCreate: (channel: PrivateChannel) => void;
  onChannelUpdate: (channel: PrivateChannel) => void;
  onChannelDelete: (channelId: string) => void;
  /**
   * A `PRESENCE_UPDATE`. `guildIds` says which path it came by (docs/03): about someone else it's
   * a live change of that path. `activity` or `customStatus` undefined: the event says nothing
   * about them (a gateway from before), and that path keeps what it had.
   */
  onPresence: (
    userId: string,
    status: PresenceStatus,
    activity?: Activity | null,
    guildIds?: readonly string[],
    customStatus?: CustomStatus | null,
  ) => void;
  /**
   * You've left a group (its `CHANNEL_DELETE`, not a closed DM): what its channel said of
   * anyone stops counting, as with `GUILD_DELETE`.
   */
  onPresenceGuildGone: (guildId: string) => void;
  /** Your settings, changed in another tab (or the game privacy). */
  onSettings: (settings: UserSettingsPayload) => void;
  /** The status you choose, painted instantly (`gateway.cambiarEstado` sends it). */
  onOwnStatus: (status: UserStatus) => void;
  /**
   * A message in a DM or a group. `counts` says whether it adds to the counter of whoever
   * didn't write it: people's messages do, system notices (a call) don't.
   */
  onMessage: (channelId: string, messageId: string, mine: boolean, counts?: boolean) => void;
  /**
   * Threads (docs/03, threads): what's learnt of some (events, lists, pages, search), merged
   * with what was known; a deleted one; following or unfollowing one; and a message in one.
   */
  rememberThreads: (threads: readonly Thread[]) => void;
  onThreadDelete: (threadId: string) => void;
  onThreadFollow: (change: ThreadMemberUpdatePayload) => void;
  /**
   * A message in a thread: one more reply. If you follow it (or it mentions you), its unreads,
   * like a channel's; if not, only the number.
   */
  onThreadMessage: (message: Message, mine: boolean, isMention: boolean) => void;
  /** A message of a thread turned into a tombstone: one reply less. */
  onThreadMessageDeleted: (threadId: string, messageId: string) => void;
  onRead: (channelId: string, messageId: string) => void;
  /**
   * "Mark unread" (docs/02, `read_states`): the pointer goes back as it comes (it doesn't
   * keep the greater one), with the recomputed counter, and the channel is held unread
   * (`unreadMarks`). The same from the API's answer and from the `manual` ack of another session.
   */
  onManualUnread: (channelId: string, pointer: string, mentionCount: number) => void;
  /** The open conversation lets go of a channel marked unread: it may read it again. */
  releaseUnreadMark: (channelId: string) => void;
  /**
   * What you've read in another session, or the echo of what was read in this one
   * (`MESSAGE_ACK`): it only moves forward (`readStateAfterAck`), and if nothing changes, the state
   * isn't even touched.
   */
  onReadAck: (reads: readonly RemoteRead[]) => void;
  onRelationshipAdd: (relationship: Relationship) => void;
  onRelationshipRemove: (userId: string) => void;
  onTyping: (channelId: string, userId: string) => void;
  /** Their message has arrived: they're no longer typing, even if the notice was still valid. */
  stopTyping: (channelId: string, userId: string) => void;
  reset: () => void;
}

const EMPTY: Omit<GatewayData, 'status'> = {
  threads: {},
  followedThreads: {},
  user: null,
  settings: null,
  relationships: [],
  privateChannels: [],
  readStates: {},
  unreadMarks: {},
  presences: {},
  activities: {},
  presencePaths: {},
  ownCustomStatus: null,
  customStatusNow: Date.now(),
  profiles: {},
  typing: {},
  servers: [],
  lastMessages: {},
  members: {},
  membersCursor: {},
  voiceStates: {},
  calls: {},
  channelTickets: {},
  mutedGuilds: {},
  mutedChannels: {},
  pinnedConversations: {},
  notificationLevels: {},
};

/** The `READY`'s pinned ones, per guild. A date that can't be understood doesn't get in. */
export function pinnedFromReady(
  pinned: readonly PinnedConversation[],
): Readonly<Record<string, number>> {
  return Object.fromEntries(
    pinned.flatMap((conversation) => {
      const since = Date.parse(conversation.pinnedAt);
      return Number.isFinite(since) ? [[conversation.guildId, since]] : [];
    }),
  );
}

function sameTicket(a: ChannelTicket | undefined, b: ChannelTicket): boolean {
  return (
    a?.number === b.number &&
    a.status === b.status &&
    a.claimedBy === b.claimedBy &&
    a.openedBy === b.openedBy
  );
}

/**
 * The tickets of some just-arrived servers, over the ones there were: out with those of the
 * channels those servers had (`before`) and in with the current ones. What doesn't change keeps
 * its object, and if nothing changes the same record is returned: a ticket's row only repaints
 * if its own changes.
 */
export function withChannelTickets(
  tickets: Readonly<Record<string, ChannelTicket>>,
  servers: readonly Pick<Server, 'channels'>[],
  before: readonly Pick<Server, 'channels'>[] = [],
): Readonly<Record<string, ChannelTicket>> {
  const fresh = new Map<string, ChannelTicket>();
  for (const server of servers) {
    for (const channel of server.channels) {
      if (channel.ticket) fresh.set(channel.id, channel.ticket);
    }
  }
  const leftover = new Set(
    before.flatMap((server) =>
      server.channels.flatMap((channel) =>
        channel.id in tickets && !fresh.has(channel.id) ? [channel.id] : [],
      ),
    ),
  );
  let result: Record<string, ChannelTicket> | null =
    leftover.size === 0
      ? null
      : Object.fromEntries(Object.entries(tickets).filter(([id]) => !leftover.has(id)));
  for (const [id, ticket] of fresh) {
    if (sameTicket(tickets[id], ticket)) continue;
    result ??= { ...tickets };
    result[id] = ticket;
  }
  return result ?? tickets;
}

/** The `READY`'s mutes, per scope. What has already expired (by the local clock) doesn't get in. */
function mutesFrom(mutes: readonly Mute[], scope: MuteScope, now: number): Record<string, number> {
  return Object.fromEntries(
    mutes.flatMap((mute) => {
      if (mute.scope !== scope) return [];
      const until = untilToMillis(mute.until);
      return isMutedNow(until, now) ? [[mute.id, until]] : [];
    }),
  );
}

/** Without what has expired; the same object if nothing is left over. */
function withoutExpired(
  mutes: Readonly<Record<string, number>>,
  now: number,
): Readonly<Record<string, number>> {
  const current = Object.entries(mutes).filter(([, until]) => isMutedNow(until, now));
  return current.length === Object.keys(mutes).length ? mutes : Object.fromEntries(current);
}

/**
 * A mute expires by itself, at its time (docs/03, muting): nobody notifies. The selectors
 * compare with the time, but they're only checked again when something changes; a timer until
 * the next one that expires removes it from the store at that moment, and with that whatever
 * needs to repaints. A single one for all, and nothing for endless ones. It isn't polling: it
 * fires once per mute.
 */
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
/** The longest wait at once (the `setTimeout` cap is about 24 days). */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

function scheduleExpiry(): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  const { mutedGuilds, mutedChannels } = useGatewayStore.getState();
  const next = Math.min(...Object.values(mutedGuilds), ...Object.values(mutedChannels));
  if (!Number.isFinite(next)) return;
  const wait = Math.min(Math.max(next - Date.now(), 0), MAX_WAIT_MS);
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    const now = Date.now();
    useGatewayStore.setState((state) => {
      const guilds = withoutExpired(state.mutedGuilds, now);
      const channels = withoutExpired(state.mutedChannels, now);
      return guilds === state.mutedGuilds && channels === state.mutedChannels
        ? state
        : { mutedGuilds: guilds, mutedChannels: channels };
    });
    scheduleExpiry();
  }, wait);
}

/**
 * "Is typing" also expires by itself (docs/03, `TYPING_START`: there is no `TYPING_STOP`). As
 * with the mutes, a timer until the next one that expires removes it from the store, and that
 * repaints whatever shows it: the line of the open conversation and the row in the lists. A
 * single one for all, instead of one per row or per conversation, and nothing endless: with
 * nobody typing, there is no timer.
 */
let typingTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleTypingExpiry(): void {
  if (typingTimer) clearTimeout(typingTimer);
  typingTimer = null;
  const next = Math.min(
    ...Object.values(useGatewayStore.getState().typing).flatMap((entries) =>
      entries.map((entry) => entry.until),
    ),
  );
  if (!Number.isFinite(next)) return;
  typingTimer = setTimeout(
    () => {
      typingTimer = null;
      useGatewayStore.setState((state) => {
        const typing = withoutExpiredTyping(state.typing, Date.now());
        return typing === state.typing ? state : { typing };
      });
      scheduleTypingExpiry();
    },
    Math.max(next - Date.now(), 0),
  );
}

/** The last messages of a server's channels, for the separate map. */
/** The last activity of a server's followed threads in the `READY`: their unreads. */
function threadLastMessagesOf(server: Server): Record<string, string> {
  return Object.fromEntries(
    (server.threads ?? []).flatMap((thread) =>
      thread.lastMessageId === null ? [] : [[thread.id, thread.lastMessageId]],
    ),
  );
}

function lastMessagesOf(server: Server): Record<string, string> {
  return Object.fromEntries(
    server.channels.flatMap((channel) =>
      channel.lastMessageId === null ? [] : [[channel.id, channel.lastMessageId]],
    ),
  );
}

/** The same game: that way the object isn't changed (nor the row repainted) if it hasn't changed. */
function sameActivity(a: Activity | undefined, b: Activity): boolean {
  return a?.name === b.name && a.gameId === b.gameId && a.startedAt === b.startedAt;
}

/**
 * Sets or removes some people's games, keeping the object of whoever still has the same one:
 * with a selector per row, only whoever has changed repaints.
 */
export function withActivities(
  before: Readonly<Record<string, Activity>>,
  changes: Iterable<readonly [string, Activity | null]>,
): Readonly<Record<string, Activity>> {
  let after: Record<string, Activity> | null = null;
  for (const [userId, activity] of changes) {
    const old = before[userId];
    if (activity === null ? old === undefined : sameActivity(old, activity)) continue;
    after ??= { ...before };
    if (activity === null) Reflect.deleteProperty(after, userId);
    else after[userId] = activity;
  }
  return after ?? before;
}

/** What's shown of people: derived from their paths, kept apart for the fine selectors. */
type PresenceSlice = Pick<GatewayData, 'presencePaths' | 'presences' | 'activities'>;

/**
 * Sets some people's paths and brings what's shown of them up to date (docs/03, who sees your status): the most visible path (`mostVisiblePresence`), or `offline` with nothing known.
 * Whoever's status and game don't change keeps the same object in `presences` and `activities`:
 * with a selector per row, only whoever has changed repaints, and a path that changes nothing
 * visible (a server saying `offline` of a friend you see) repaints nobody.
 */
export function withPresencePaths(
  before: PresenceSlice,
  changes: Iterable<readonly [userId: string, paths: PresencePaths]>,
): PresenceSlice {
  let presencePaths: Record<string, PresencePaths> | null = null;
  let presences: Record<string, PresenceStatus> | null = null;
  const games: [string, Activity | null][] = [];
  for (const [userId, paths] of changes) {
    presencePaths ??= { ...before.presencePaths };
    if (Object.keys(paths).length === 0) Reflect.deleteProperty(presencePaths, userId);
    else presencePaths[userId] = paths;
    const shown = mostVisiblePresence(paths);
    const status = shown?.status ?? 'offline';
    if ((presences ?? before.presences)[userId] !== status) {
      presences ??= { ...before.presences };
      presences[userId] = status;
    }
    games.push([userId, status === 'offline' ? null : (shown?.activity ?? null)]);
  }
  return {
    presencePaths: presencePaths ?? before.presencePaths,
    presences: presences ?? before.presences,
    activities: withActivities(before.activities, games),
  };
}

/** `path` taken away from everyone who has it (you left that guild). */
function withoutPathForAll(before: PresenceSlice, path: string): PresenceSlice {
  return withPresencePaths(
    before,
    Object.entries(before.presencePaths).flatMap(([userId, paths]) =>
      path in paths ? [[userId, withoutPresencePath(paths, path)] as const] : [],
    ),
  );
}

/** `path` taken away from some people (they left that guild). Nothing changes if they lacked it. */
function withoutPathFor(
  before: PresenceSlice,
  path: string,
  userIds: readonly string[],
): PresenceSlice {
  return withPresencePaths(
    before,
    userIds.flatMap((userId) => {
      const paths = before.presencePaths[userId];
      return paths && path in paths ? [[userId, withoutPresencePath(paths, path)] as const] : [];
    }),
  );
}

/** What a path says: offline carries neither game nor custom status (docs/03). */
function pathPresence(
  status: PresenceStatus,
  activity: Activity | null,
  customStatus: CustomStatus | null,
): PathPresence {
  return status === 'offline'
    ? { status, activity: null, customStatus: null }
    : { status, activity, customStatus };
}

/**
 * What the `READY` says of everyone in it, already computed for you (R6): the path `seed` of
 * each person but you, and what's shown from it. You keep your chosen status.
 */
function seedPresences(ready: ReadyPayload, people: readonly PublicUser[]): PresenceSlice {
  const games = new Map(
    ((ready as { activities?: readonly UserActivity[] }).activities ?? []).map(
      ({ userId, ...activity }) => [userId, activity] as const,
    ),
  );
  const statuses = new Map(
    ((ready as { customStatuses?: readonly UserCustomStatus[] }).customStatuses ?? []).map(
      ({ userId, ...customStatus }) => [userId, customStatus] as const,
    ),
  );
  const seeded = withPresencePaths(
    { presencePaths: {}, presences: {}, activities: {} },
    people.flatMap((person) =>
      person.id === ready.user.id
        ? []
        : [
            [
              person.id,
              {
                [SEED_PRESENCE_PATH]: pathPresence(
                  person.status,
                  games.get(person.id) ?? null,
                  statuses.get(person.id) ?? null,
                ),
              },
            ] as const,
          ],
    ),
  );
  return { ...seeded, presences: { ...seeded.presences, [ready.user.id]: ready.user.status } };
}

/**
 * Brings the profiles up to date with what something fresh brings. If nobody changes, it
 * returns the same object: that way nobody repaints because of a repeated
 * `USER_PROFILE_UPDATE` (it arrives once for each shared guild) nor because of each tab's
 * `GET /users/@me`.
 */
function withProfiles(
  profiles: Readonly<Record<string, PublicProfile>>,
  fresh: readonly PublicProfile[],
): Readonly<Record<string, PublicProfile>> {
  let result: Record<string, PublicProfile> | null = null;
  for (const profile of fresh) {
    const current = (result ?? profiles)[profile.id];
    if (current && sameProfile(current, profile)) continue;
    result ??= { ...profiles };
    result[profile.id] = profileOf(profile);
  }
  return result ?? profiles;
}

function groupVoice(states: readonly VoiceState[]): Record<string, Record<string, VoiceState>> {
  const byServer: Record<string, Record<string, VoiceState>> = {};
  for (const state of states) {
    byServer[state.guildId] = { ...byServer[state.guildId], [state.userId]: state };
  }
  return byServer;
}

export const useGatewayStore = create<GatewayState>((set, get) => ({
  status: 'disconnected',
  ...EMPTY,

  setStatus: (status) => {
    set({ status });
  },

  /**
   * The READY brings the whole snapshot and **replaces** whatever there was.
   *
   * It's exactly what makes reconnecting leave the client consistent even if some event was
   * lost on the way: it isn't mixed with the old, it's replaced.
   */
  onReady: (ready) => {
    // A gateway from before the mutes doesn't send them: nothing muted.
    const mutes = (ready as { mutes?: readonly Mute[] }).mutes ?? [];
    // Nor one from before the notification levels (0.0.23): every server, "only mentions".
    const levels =
      (ready as { notificationLevels?: readonly GuildNotificationLevel[] }).notificationLevels ??
      [];
    // Nor one from before the pinned ones: nothing pinned.
    const pinned =
      (ready as { pinnedConversations?: readonly PinnedConversation[] }).pinnedConversations ?? [];
    // All the people who come in the snapshot, you included.
    const people: PublicUser[] = [
      ready.user,
      ...(ready.relationships as Relationship[]).map((relationship) => relationship.user),
      ...(ready.privateChannels as PrivateChannel[]).flatMap((channel) => channel.recipients),
    ];
    set((state) => ({
      status: 'ready',
      user: ready.user,
      // The microphone, the speakers and the talk key, this machine's (voice-devices.ts).
      settings: withMachineVoiceDevices(ready.settings),
      relationships: ready.relationships as Relationship[],
      privateChannels: ready.privateChannels as PrivateChannel[],
      readStates: Object.fromEntries(
        (
          ready.readStates as {
            channelId: string;
            lastReadMessageId: string | null;
            mentionCount: number;
          }[]
        ).map((readState) => [
          readState.channelId,
          { lastReadMessageId: readState.lastReadMessageId, mentionCount: readState.mentionCount },
        ]),
      ),
      // The snapshot brings everyone's status already resolved **for you** (R6), as the path
      // `seed`: from here the PRESENCE_UPDATEs keep it alive, by paths. What's from before
      // reconnecting may be stale: it's replaced, like everything else. (A gateway from before
      // the games doesn't send them, nor one from before 0.0.28 the custom statuses.)
      ...seedPresences(ready, people),
      // Yours, from your user (Klang 0.0.28; a gateway from before doesn't send it).
      ownCustomStatus: ready.user.customStatus ?? null,
      customStatusNow: Date.now(),
      // The profiles aren't emptied: the messages already loaded keep copies from before, and
      // without this they'd paint them again. They're brought up to date with whoever comes in
      // the snapshot.
      profiles: withProfiles(state.profiles, people),
      typing: {},
      servers: ready.guilds,
      // The followed active threads (docs/03, threads): an older gateway doesn't send them.
      ...threadsFromReady(ready.guilds, state.threads),
      lastMessages: Object.assign(
        {},
        ...ready.guilds.map(lastMessagesOf),
        ...ready.guilds.map(threadLastMessagesOf),
      ) as Record<string, string>,
      // The previous ones are replaced: the snapshot brings each ticket as it is.
      channelTickets: withChannelTickets({}, ready.guilds),
      // Members are requested on demand; those from before reconnecting may be stale.
      members: {},
      membersCursor: {},
      voiceStates: groupVoice(ready.voiceStates),
      calls: Object.fromEntries(ready.calls.map((call) => [call.channelId, call])),
      mutedGuilds: mutesFrom(mutes, 'guild', Date.now()),
      mutedChannels: mutesFrom(mutes, 'channel', Date.now()),
      pinnedConversations: pinnedFromReady(pinned),
      notificationLevels: Object.fromEntries(
        levels.flatMap(({ guildId, level }) => (level === 'mentions' ? [] : [[guildId, level]])),
      ),
    }));
    scheduleExpiry();
  },

  onNotificationLevel: (guildId, level) => {
    set((state) => {
      const before = state.notificationLevels;
      if (level === 'mentions') {
        if (!(guildId in before)) return state;
        const { [guildId]: _removed, ...rest } = before;
        return { notificationLevels: rest };
      }
      return before[guildId] === level
        ? state
        : { notificationLevels: { ...before, [guildId]: level } };
    });
  },

  onConversationPin: (guildId, since) => {
    set((state) => {
      const before = state.pinnedConversations;
      if (since === null) {
        if (!(guildId in before)) return state;
        const { [guildId]: _removed, ...rest } = before;
        return { pinnedConversations: rest };
      }
      return before[guildId] === since
        ? state
        : { pinnedConversations: { ...before, [guildId]: since } };
    });
  },

  onMute: (scope, id, until) => {
    set((state) => {
      const before = scope === 'guild' ? state.mutedGuilds : state.mutedChannels;
      const withMutes = (next: Readonly<Record<string, number>>): Partial<GatewayData> =>
        scope === 'guild' ? { mutedGuilds: next } : { mutedChannels: next };
      if (until === null || !isMutedNow(until)) {
        if (!(id in before)) return state;
        const { [id]: _removed, ...rest } = before;
        return withMutes(rest);
      }
      return before[id] === until ? state : withMutes({ ...before, [id]: until });
    });
    scheduleExpiry();
  },

  /**
   * A new server, or the same one with its rebuilt view: it's replaced whole.
   *
   * The rebuilt one arrives every time its channels, its roles or your permissions change, so
   * replacing it is what makes a channel that was closed to you disappear and one that was
   * opened to you appear, with no more logic than this.
   */
  onGuildCreate: (server) => {
    set((state) => {
      const before = state.servers.find((existing) => existing.id === server.id);
      return {
        // A new one (created or joined) goes at the very top, as in Discord and as the next
        // READY returns it (docs/02, `rail_position`): the order of the others isn't touched.
        servers: before
          ? state.servers.map((existing) => (existing === before ? server : existing))
          : [server, ...state.servers],
        lastMessages: { ...state.lastMessages, ...lastMessagesOf(server) },
        channelTickets: withChannelTickets(state.channelTickets, [server], before ? [before] : []),
      };
    });
  },

  onGuildPositions: (guildIds) => {
    set((state) => {
      const servers = applyRailOrder(state.servers, guildIds);
      return servers === state.servers ? state : { servers };
    });
  },

  /**
   * A channel just created by me, as the API returns it to me.
   *
   * The rebuilt view arrives through the gateway a few tens of milliseconds later and replaces
   * everything; this only makes whoever creates it enter it instantly, without waiting for
   * that round trip.
   */
  onChannelAdded: (channel) => {
    set((state) => ({
      servers: state.servers.map((server) =>
        server.id === channel.guildId && !server.channels.some((c) => c.id === channel.id)
          ? { ...server, channels: [...server.channels, channel] }
          : server,
      ),
    }));
  },

  /**
   * A reorder done here, applied without waiting: when dropping something being dragged, it
   * has to stay where it was dropped, not go back and then jump to its place when the rebuilt
   * view arrives.
   */
  onChannelsReordered: (guildId, items) => {
    const byId = new Map(items.map((item) => [item.id, item]));
    set((state) => ({
      servers: state.servers.map((server) =>
        server.id !== guildId
          ? server
          : {
              ...server,
              channels: server.channels.map((channel) => {
                const item = byId.get(channel.id);
                return item
                  ? {
                      ...channel,
                      position: item.position,
                      parentId: item.parentId === undefined ? channel.parentId : item.parentId,
                    }
                  : channel;
              }),
            },
      ),
    }));
  },

  onOwnRoles: (guildId, roleIds) => {
    set((state) => {
      const server = state.servers.find((existing) => existing.id === guildId);
      // The same as there already was: without repainting anything.
      if (
        !server ||
        (server.me.roleIds.length === roleIds.length &&
          roleIds.every((id) => server.me.roleIds.includes(id)))
      ) {
        return state;
      }
      return {
        servers: state.servers.map((existing) =>
          existing.id === guildId
            ? { ...existing, me: { ...existing.me, roleIds: [...roleIds] } }
            : existing,
        ),
      };
    });
  },

  onOwnNickname: (guildId, nickname) => {
    set((state) => {
      const server = state.servers.find((existing) => existing.id === guildId);
      if (!server || server.me.nickname === nickname) return state;
      return {
        servers: state.servers.map((existing) =>
          existing.id === guildId ? { ...existing, me: { ...existing.me, nickname } } : existing,
        ),
      };
    });
  },

  onGuildPrivacy: (guildId, allowDms) => {
    set((state) => {
      const server = state.servers.find((existing) => existing.id === guildId);
      if (!server || (server.me.allowDms ?? true) === allowDms) return state;
      return {
        servers: state.servers.map((existing) =>
          existing.id === guildId ? { ...existing, me: { ...existing.me, allowDms } } : existing,
        ),
      };
    });
  },

  onOwnGuildProfile: (guildId, member) => {
    set((state) => {
      const server = state.servers.find((existing) => existing.id === guildId);
      if (!server) return state;
      const next = {
        avatarUrl: member.avatarUrl === undefined ? server.me.avatarUrl : member.avatarUrl,
        bannerUrl: member.bannerUrl === undefined ? server.me.bannerUrl : member.bannerUrl,
        bio: member.bio === undefined ? server.me.bio : member.bio,
      };
      if (
        (next.avatarUrl ?? null) === (server.me.avatarUrl ?? null) &&
        (next.bannerUrl ?? null) === (server.me.bannerUrl ?? null) &&
        (next.bio ?? null) === (server.me.bio ?? null)
      ) {
        return state;
      }
      return {
        servers: state.servers.map((existing) =>
          existing.id === guildId ? { ...existing, me: { ...existing.me, ...next } } : existing,
        ),
      };
    });
  },

  onRolesReordered: (guildId, items) => {
    const byId = new Map(items.map((item) => [item.id, item.position]));
    set((state) => ({
      servers: state.servers.map((server) =>
        server.id !== guildId
          ? server
          : {
              ...server,
              roles: server.roles.map((role) => ({
                ...role,
                position: byId.get(role.id) ?? role.position,
              })),
            },
      ),
    }));
  },

  onGuildUpdate: (meta) => {
    set((state) => ({
      servers: state.servers.map((existing) =>
        existing.id === meta.id ? { ...existing, ...meta } : existing,
      ),
    }));
  },

  onGuildTier: (guildId, tier, tierExpiresAt, overture) => {
    set((state) => ({
      servers: state.servers.map((existing) =>
        existing.id === guildId ? { ...existing, tier, tierExpiresAt, overture } : existing,
      ),
    }));
  },

  onGuildEmojis: (guildId, emojis) => {
    set((state) => ({
      servers: state.servers.map((existing) =>
        existing.id === guildId ? { ...existing, emojis: [...emojis] } : existing,
      ),
    }));
  },

  onGuildStickers: (guildId, stickers) => {
    set((state) => ({
      servers: state.servers.map((existing) =>
        existing.id === guildId ? { ...existing, stickers: [...stickers] } : existing,
      ),
    }));
  },

  onVoiceChannelStatus: (guildId, channelId, status) => {
    set((state) => {
      const server = state.servers.find((s) => s.id === guildId);
      const channel = server?.channels.find((c) => c.id === channelId);
      // A channel that isn't visible (or hasn't arrived yet) has nothing to change, and the
      // same again neither: that way the list doesn't repaint for nothing.
      if (!server || !channel || (channel.voiceStatus ?? null) === status) return {};
      const { voiceStatus: _previous, ...withoutStatus } = channel;
      const updated: ServerChannel =
        status === null ? withoutStatus : { ...withoutStatus, voiceStatus: status };
      return {
        servers: state.servers.map((existing) =>
          existing === server
            ? {
                ...existing,
                channels: existing.channels.map((c) => (c === channel ? updated : c)),
              }
            : existing,
        ),
      };
    });
  },

  onGuildDelete: (guildId) => {
    set((state) => {
      const { [guildId]: _members, ...members } = state.members;
      const { [guildId]: _cursor, ...membersCursor } = state.membersCursor;
      const before = state.servers.find((existing) => existing.id === guildId);
      return {
        servers: state.servers.filter((existing) => existing.id !== guildId),
        members,
        membersCursor,
        channelTickets: withChannelTickets(state.channelTickets, [], before ? [before] : []),
        // What its channel said of anyone stops counting (docs/03, who sees your status).
        ...withoutPathForAll(state, guildPresencePath(guildId)),
      };
    });
  },

  onChannelTicket: (channelId, ticket) => {
    set((state) =>
      // The same again repaints nothing.
      sameTicket(state.channelTickets[channelId], ticket)
        ? state
        : { channelTickets: { ...state.channelTickets, [channelId]: ticket } },
    );
  },

  onMemberUpsert: (member, isJoin) => {
    set((state) => {
      // Only a join moves the counter. "I didn't have them in the list" isn't enough: the list
      // is only what has been loaded, and a role change of someone not loaded isn't anyone
      // new. My own join neither: my GUILD_CREATE already brings the number with me in it.
      const adds =
        isJoin &&
        member.user.id !== state.user?.id &&
        !state.members[member.guildId]?.[member.user.id];
      return {
        members: {
          ...state.members,
          [member.guildId]: { ...state.members[member.guildId], [member.user.id]: member },
        },
        // Not a presence (docs/03): the API doesn't know the effective status nor who may see it
        // (R6). The presence comes only from the gateway, by paths.
        servers: adds
          ? state.servers.map((server) =>
              server.id === member.guildId
                ? { ...server, memberCount: server.memberCount + 1 }
                : server,
            )
          : state.servers,
      };
    });
  },

  onMemberRemove: (guildId, userId) => {
    set((state) => {
      const { [userId]: _removed, ...rest } = state.members[guildId] ?? {};
      return {
        // They're no longer on this server's path (R6): what it said of them stops counting.
        ...withoutPathFor(state, guildPresencePath(guildId), [userId]),
        members: { ...state.members, [guildId]: rest },
        servers: state.servers.map((server) =>
          server.id === guildId
            ? { ...server, memberCount: Math.max(0, server.memberCount - 1) }
            : server,
        ),
      };
    });
  },

  /**
   * A page of members. The searches (with `query`) also bring members, but they don't move
   * the cursor: they're not a page of the walk.
   */
  /** Someone joins, changes (mutes themselves) or leaves a voice channel. */
  onVoiceState: (event) => {
    set((state) => {
      const current = state.voiceStates[event.guildId] ?? {};
      const { [event.userId]: previous, ...rest } = current;
      // The order of the keys is the order people joined in (a call's tiles follow it): a
      // change in the same channel (muting, the camera) keeps their place, so it's replaced
      // where it is; joining or moving to another channel puts them last.
      const ofServer =
        event.channelId === null
          ? rest
          : previous?.channelId === event.channelId
            ? { ...current, [event.userId]: event }
            : { ...rest, [event.userId]: event };
      return { voiceStates: { ...state.voiceStates, [event.guildId]: ofServer } };
    });
  },

  onCall: (call) => {
    set((state) => ({ calls: { ...state.calls, [call.channelId]: call } }));
  },

  onCallDelete: (channelId) => {
    set((state) => {
      const { [channelId]: _ended, ...rest } = state.calls;
      return { calls: rest };
    });
  },

  onMembersChunk: (chunk) => {
    set((state) => ({
      members: {
        ...state.members,
        [chunk.guildId]: {
          ...state.members[chunk.guildId],
          ...Object.fromEntries(chunk.members.map((member) => [member.user.id, member])),
        },
      },
      // A snapshot of this guild's path (docs/03): it doesn't drop the `seed`. Those of the page
      // that don't come in `activities` aren't playing anything (now). Not about yourself: you
      // have no paths.
      ...(() => {
        const games = new Map(
          ((chunk as { activities?: readonly UserActivity[] }).activities ?? []).map(
            ({ userId, ...activity }) => [userId, activity] as const,
          ),
        );
        const statuses = new Map(
          ((chunk as { customStatuses?: readonly UserCustomStatus[] }).customStatuses ?? []).map(
            ({ userId, ...customStatus }) => [userId, customStatus] as const,
          ),
        );
        const path = guildPresencePath(chunk.guildId);
        return withPresencePaths(
          state,
          chunk.members.flatMap((member) => {
            const id = member.user.id;
            if (id === state.user?.id) return [];
            const presence = pathPresence(
              member.user.status,
              games.get(id) ?? null,
              statuses.get(id) ?? null,
            );
            return [[id, withPathPresence(state.presencePaths[id] ?? {}, path, presence)] as const];
          }),
        );
      })(),
      // Only a page moves the cursor: a search, who is online and some people by id (0.0.32) are
      // merged with what's loaded and nothing else (docs/03, `REQUEST_MEMBERS`).
      membersCursor: isMembersPage(chunk)
        ? { ...state.membersCursor, [chunk.guildId]: chunk.nextCursor }
        : state.membersCursor,
    }));
  },

  /**
   * A message in a server channel: it moves its last message and, if it mentions you, the
   * counter. Your own is taken as read at once, as in DMs.
   */
  onServerMessage: (message, mine, isMention) => {
    set((state) => {
      const previous = state.readStates[message.channelId];
      return {
        ...(mine ? { unreadMarks: withoutMark(state.unreadMarks, message.channelId) } : {}),
        lastMessages: { ...state.lastMessages, [message.channelId]: message.id },
        readStates: mine
          ? {
              ...state.readStates,
              [message.channelId]: { lastReadMessageId: message.id, mentionCount: 0 },
            }
          : isMention
            ? {
                ...state.readStates,
                [message.channelId]: {
                  lastReadMessageId: previous?.lastReadMessageId ?? null,
                  mentionCount: (previous?.mentionCount ?? 0) + 1,
                },
              }
            : state.readStates,
      };
    });
  },

  /**
   * Your user, from your `USER_UPDATE`. It also goes to your live profile: your old messages,
   * and the lists where you show, have to change in all your tabs.
   */
  onUserUpdate: (user) => {
    set((state) => ({
      user,
      profiles: withProfiles(state.profiles, [user]),
      // Your custom status comes in your copy (an API from before 0.0.28 doesn't send it).
      ...(user.customStatus === undefined ? {} : { ownCustomStatus: user.customStatus }),
    }));
  },

  /**
   * Someone's profile (`USER_PROFILE_UPDATE`). It arrives once for each guild shared with that
   * person: if nothing changes, the state isn't even touched.
   */
  onProfile: (profile) => {
    set((state) => {
      const profiles = withProfiles(state.profiles, [profile]);
      return profiles === state.profiles ? state : { profiles };
    });
  },

  onChannelCreate: (channel) => {
    set((state) => {
      const existing = conversationById(state.privateChannels, channel.channelId);
      if (!existing) return { privateChannels: [channel, ...state.privateChannels] };
      // Already here: only whether it's in your requests can have changed (R2), and the event
      // carries the whole conversation, so a missing one is "in your list".
      const requestSince = channel.requestSince ?? null;
      if ((existing.requestSince ?? null) === requestSince) return state;
      return {
        privateChannels: state.privateChannels.map((item) =>
          item === existing ? { ...item, requestSince } : item,
        ),
      };
    });
  },

  onChannelUpdate: (channel) => {
    set((state) => ({
      // Whoever is no longer in the group isn't on its path any more (R6): what it said of them
      // stops counting, or it would keep them as they were when they left.
      ...withoutPathFor(
        state,
        guildPresencePath(channel.guildId),
        (conversationById(state.privateChannels, channel.channelId)?.recipients ?? []).flatMap(
          (before) =>
            channel.recipients.some((after) => after.id === before.id) ? [] : [before.id],
        ),
      ),
      privateChannels: state.privateChannels.map((existing) =>
        existing.channelId === channel.channelId
          ? // Field by field and not with a spread: the event doesn't bring `lastMessageId`, and
            // the list order depends on it.
            {
              ...existing,
              type: channel.type,
              name: channel.name,
              iconUrl: channel.iconUrl,
              ownerId: channel.ownerId,
              recipients: channel.recipients,
              // Accepted (R2): the event carries the whole conversation, `null` or missing.
              requestSince: channel.requestSince ?? null,
            }
          : existing,
      ),
    }));
  },

  /**
   * The conversation leaves the list: you've closed it or left (or been removed). If it was
   * pinned, it's unpinned with it, as in the database (docs/02, pinned conversations): no
   * other notice arrives, and if it comes back, it comes back unpinned.
   */
  onChannelDelete: (channelId) => {
    set((state) => {
      const guildId = conversationById(state.privateChannels, channelId)?.guildId;
      const { [guildId ?? '']: _removed, ...withoutIt } = state.pinnedConversations;
      return {
        privateChannels: state.privateChannels.filter(
          (existing) => existing.channelId !== channelId,
        ),
        ...(guildId !== undefined && guildId in state.pinnedConversations
          ? { pinnedConversations: withoutIt }
          : {}),
      };
    });
  },

  /**
   * A new message moves the channel's last one, and with it what's left to read.
   *
   * Your own is taken as read at once: nobody has pending to read what they've just written,
   * and waiting for the read confirmation to come back would make the list's indicator
   * flicker.
   */
  onMessage: (channelId, messageId, mine, counts = true) => {
    set((state) => {
      const previous = state.readStates[channelId];
      return {
        // Writing lets go of what was marked unread by hand: it's read now (docs/02).
        ...(mine ? { unreadMarks: withoutMark(state.unreadMarks, channelId) } : {}),
        privateChannels: state.privateChannels.map((channel) =>
          channel.channelId === channelId ? { ...channel, lastMessageId: messageId } : channel,
        ),
        // In private each message from someone else counts as a mention, as the API counts it
        // (`countUnread`): it's the number shown on the rail.
        readStates: mine
          ? {
              ...state.readStates,
              [channelId]: { lastReadMessageId: messageId, mentionCount: 0 },
            }
          : counts
            ? {
                ...state.readStates,
                [channelId]: {
                  lastReadMessageId: previous?.lastReadMessageId ?? null,
                  mentionCount: (previous?.mentionCount ?? 0) + 1,
                },
              }
            : state.readStates,
      };
    });
  },

  rememberThreads: (threads) => {
    if (threads.length === 0) return;
    set((state) => {
      let next = state.threads;
      let followed = state.followedThreads;
      let lastMessages = state.lastMessages;
      for (const thread of threads) {
        next = withThread(next, thread);
        // A list says whether you follow each one (an event doesn't): a followed thread that
        // went quiet and came back shows under its channel again.
        if (thread.following === true && followed[thread.id] !== true) {
          followed = { ...followed, [thread.id]: true };
          if (thread.lastMessageId !== null) {
            lastMessages = { ...lastMessages, [thread.id]: thread.lastMessageId };
          }
        } else if (thread.following === false && followed[thread.id] === true) {
          const { [thread.id]: _gone, ...rest } = followed;
          followed = rest;
        }
      }
      return next === state.threads && followed === state.followedThreads
        ? state
        : { threads: next, followedThreads: followed, lastMessages };
    });
  },

  onThreadDelete: (threadId) => {
    set((state) => {
      if (!(threadId in state.threads) && !(threadId in state.followedThreads)) return state;
      const { [threadId]: _thread, ...threads } = state.threads;
      const { [threadId]: _followed, ...followedThreads } = state.followedThreads;
      return { threads, followedThreads };
    });
  },

  onThreadFollow: (change) => {
    set((state) => {
      const threads = change.thread ? withThread(state.threads, change.thread) : state.threads;
      if (change.following) {
        const last = change.thread?.lastMessageId ?? null;
        return {
          threads,
          followedThreads: { ...state.followedThreads, [change.threadId]: true },
          // Its last activity, so its unreads show from now on. Also what brings back a followed
          // thread a message revived after 7 days (`revived`, docs/03): its activity moves into the
          // window and it goes back under its channel, unread.
          ...(last === null
            ? {}
            : { lastMessages: { ...state.lastMessages, [change.threadId]: last } }),
        };
      }
      const { [change.threadId]: _followed, ...followedThreads } = state.followedThreads;
      return { threads, followedThreads };
    });
  },

  onThreadMessage: (message, mine, isMention) => {
    set((state) => {
      const threadId = message.channelId;
      const threads = withThreadMessage(state.threads, threadId, message.id, 1);
      const followed = threadId in state.followedThreads;
      if (!followed && !isMention && !mine) {
        return threads === state.threads ? state : { threads };
      }
      const previous = state.readStates[threadId];
      return {
        threads,
        ...(mine ? { unreadMarks: withoutMark(state.unreadMarks, threadId) } : {}),
        lastMessages: { ...state.lastMessages, [threadId]: message.id },
        readStates: mine
          ? { ...state.readStates, [threadId]: { lastReadMessageId: message.id, mentionCount: 0 } }
          : isMention
            ? {
                ...state.readStates,
                [threadId]: {
                  lastReadMessageId: previous?.lastReadMessageId ?? null,
                  mentionCount: (previous?.mentionCount ?? 0) + 1,
                },
              }
            : state.readStates,
      };
    });
  },

  onThreadMessageDeleted: (threadId, messageId) => {
    set((state) => {
      const threads = withThreadMessage(state.threads, threadId, messageId, -1);
      return threads === state.threads ? state : { threads };
    });
  },

  onRead: (channelId, messageId) => {
    set((state) => {
      // It only moves forward, as in the API (`greatest`): reading something older than what's
      // already read (the last visible one, with a newer message removed) can't turn the
      // unread indicator back on.
      const previous = state.readStates[channelId]?.lastReadMessageId ?? null;
      const read = previous !== null && BigInt(previous) > BigInt(messageId) ? previous : messageId;
      return {
        readStates: {
          ...state.readStates,
          [channelId]: { lastReadMessageId: read, mentionCount: 0 },
        },
        unreadMarks: withoutMark(state.unreadMarks, channelId),
      };
    });
  },

  onManualUnread: (channelId, pointer, mentionCount) => {
    set((state) => {
      const previous = state.readStates[channelId];
      if (
        previous?.lastReadMessageId === pointer &&
        previous.mentionCount === mentionCount &&
        state.unreadMarks[channelId] === pointer
      ) {
        // The echo of what this session already did: nothing changes, nothing repaints.
        return state;
      }
      return {
        readStates: {
          ...state.readStates,
          [channelId]: { lastReadMessageId: pointer, mentionCount },
        },
        unreadMarks: { ...state.unreadMarks, [channelId]: pointer },
      };
    });
  },

  releaseUnreadMark: (channelId) => {
    set((state) => {
      const unreadMarks = withoutMark(state.unreadMarks, channelId);
      return unreadMarks === state.unreadMarks ? state : { unreadMarks };
    });
  },

  onReadAck: (reads) => {
    set((state) => {
      let readStates: Record<string, ReadState> | null = null;
      let unreadMarks = state.unreadMarks;
      for (const { channelId, messageId, manual, mentionCount } of reads) {
        if (manual) {
          // Marked unread in a session of yours: as it comes, also backwards (docs/03).
          const previous = (readStates ?? state.readStates)[channelId];
          const count = mentionCount ?? 0;
          if (unreadMarks[channelId] !== messageId) {
            unreadMarks = { ...unreadMarks, [channelId]: messageId };
          }
          if (previous?.lastReadMessageId === messageId && previous.mentionCount === count) {
            continue;
          }
          readStates ??= { ...state.readStates };
          readStates[channelId] = { lastReadMessageId: messageId, mentionCount: count };
          continue;
        }
        // Read past what was marked unread (in another session): there's nothing to hold.
        const mark = unreadMarks[channelId];
        if (mark !== undefined && BigInt(messageId) > BigInt(mark)) {
          unreadMarks = withoutMark(unreadMarks, channelId);
        }
        const last =
          state.lastMessages[channelId] ??
          conversationById(state.privateChannels, channelId)?.lastMessageId;
        const next = readStateAfterAck(
          (readStates ?? state.readStates)[channelId],
          last,
          messageId,
        );
        if (next === null) continue;
        readStates ??= { ...state.readStates };
        readStates[channelId] = next;
      }
      // Without changes (the echo of what this session has already marked), the same state:
      // zustand notifies nobody and nothing repaints.
      if (readStates === null && unreadMarks === state.unreadMarks) return state;
      return { ...(readStates === null ? {} : { readStates }), unreadMarks };
    });
  },

  onPresence: (userId, status, activity, guildIds, customStatus) => {
    set((state) => {
      if (userId !== state.user?.id) {
        // Someone else: a live change of the path it came by (docs/03). It drops the `seed`.
        const paths = state.presencePaths[userId] ?? {};
        const path = presencePathKey(guildIds ?? []);
        const previous = paths[path];
        const presence = pathPresence(
          status,
          // Without them in the event, that path keeps what it had.
          activity === undefined ? (previous?.activity ?? null) : activity,
          customStatus === undefined ? (previous?.customStatus ?? null) : customStatus,
        );
        return withPresencePaths(state, [[userId, withLivePresence(paths, path, presence)]]);
      }
      // Offline plays nothing; without `activity` in the event, the game doesn't change.
      const game = status === 'offline' ? null : activity;
      const activities =
        game === undefined ? state.activities : withActivities(state.activities, [[userId, game]]);
      // Oneself. Through their channel arrives the status they've chosen (also "invisible"),
      // and through the servers, what the others see: if they've gone invisible, that's
      // "offline", and it isn't what their card has to paint while they use it.
      if (status === 'offline') return {};
      return {
        user: { ...state.user, status },
        presences: { ...state.presences, [userId]: status },
        activities,
        // Yours, while it travels with it (your own tabs get it even while invisible).
        ...(customStatus === undefined ? {} : { ownCustomStatus: customStatus }),
      };
    });
  },

  onSettings: (settings) => {
    // Another session's devices aren't this machine's (voice-devices.ts).
    set({ settings: withMachineVoiceDevices(settings) });
  },

  onOwnStatus: (status) => {
    set((state) =>
      state.user
        ? {
            user: { ...state.user, status },
            presences: { ...state.presences, [state.user.id]: status },
          }
        : {},
    );
  },

  onRelationshipAdd: (relationship) => {
    set((state) => ({
      relationships: [
        ...state.relationships.filter((existing) => existing.user.id !== relationship.user.id),
        relationship,
      ],
    }));
  },

  onRelationshipRemove: (userId) => {
    set((state) => ({
      relationships: state.relationships.filter((existing) => existing.user.id !== userId),
      // You're no longer friends: their friend path stops counting (docs/03). The API has just
      // told you what the paths you still share say (`announceFriendshipEnded`).
      ...withoutPathFor(state, FRIEND_PRESENCE_PATH, [userId]),
    }));
  },

  onPresenceGuildGone: (guildId) => {
    set((state) => withoutPathForAll(state, guildPresencePath(guildId)));
  },

  onTyping: (channelId, userId) => {
    const now = Date.now();
    const until = now + TYPING_TTL_MS;

    set((state) => {
      const before = state.typing[channelId] ?? [];
      // Whoever was already typing stays in their place and only extends their deadline: they
      // notify every 5 s, and if they moved to the end each time, the faces in the row
      // (docs/08) would change order.
      const stillTyping = before.some((entry) => entry.userId === userId);
      const current = before
        .filter((entry) => entry.until > now || entry.userId === userId)
        .map((entry) => (entry.userId === userId ? { userId, until } : entry));

      return {
        typing: {
          ...state.typing,
          [channelId]: stillTyping ? current : [...current, { userId, until }],
        },
      };
    });
    scheduleTypingExpiry();
  },

  stopTyping: (channelId, userId) => {
    // Almost no message arrives with its author noted: without a change there's no new state,
    // and nobody watching "typing" repaints for each message.
    const current = get().typing[channelId];
    if (!current?.some((entry) => entry.userId === userId)) return;

    set((state) => ({
      typing: {
        ...state.typing,
        [channelId]: (state.typing[channelId] ?? []).filter((entry) => entry.userId !== userId),
      },
    }));
  },

  reset: () => {
    set({ status: 'disconnected', ...EMPTY });
    scheduleExpiry();
  },
}));

/**
 * Who is typing in a channel (`whoIsTyping`), as a fine subscription: a list of ids that only
 * changes when **that** channel's changes. A notice in another channel, or someone who keeps
 * typing and extends their deadline, repaints nothing.
 */
export function useWhoIsTyping(channelId: string): readonly string[] {
  return useGatewayStore(
    useShallow((state) =>
      whoIsTyping(state.typing[channelId], state.user?.id, state.relationships, Date.now()),
    ),
  );
}

/**
 * Whether a channel has something unread.
 *
 * It's compared with BigInt and not with `>` on the strings: snowflakes grow in digits over
 * time and comparing texts of different length gives absurd results as soon as two
 * generations of ids coexist.
 */
export function hasUnread(channel: PrivateChannel, readState: ReadState | undefined): boolean {
  if (channel.lastMessageId == null) return false;
  if (!readState?.lastReadMessageId) return true;

  return BigInt(channel.lastMessageId) > BigInt(readState.lastReadMessageId);
}

/** The channels of your servers, once for each new list of servers. */
let cachedChannels: {
  readonly of: readonly Server[];
  readonly ids: ReadonlySet<string>;
} | null = null;

function serverChannelIds(servers: readonly Server[]): ReadonlySet<string> {
  if (cachedChannels?.of !== servers) {
    cachedChannels = {
      of: servers,
      ids: new Set(servers.flatMap((server) => server.channels.map((channel) => channel.id))),
    };
  }
  return cachedChannels.ids;
}

/** What the pending counts look at. Without mutes (an older client), nothing muted. */
type PendingSource = Pick<GatewayState, 'readStates' | 'privateChannels' | 'servers'> &
  Partial<MuteState> &
  Partial<ThreadsState>;

/**
 * The mentions waiting for you in what you see: your servers and the conversations in your
 * list. A closed DM (docs/02, closing a DM) keeps its read state for when it comes back,
 * and a group you've left, its own until reloading: neither calls for you while it isn't in
 * the list.
 */
export function visibleMentions(state: PendingSource, now: number = Date.now()): number {
  let total = 0;
  for (const [channelId, readState] of Object.entries(state.readStates)) {
    if (readState.mentionCount === 0) continue;
    // A followed thread of a server (docs/03, threads) counts like its channel.
    const threadParent =
      state.followedThreads?.[channelId] === true
        ? state.threads?.[channelId]?.parentId
        : undefined;
    if (
      serverChannelIds(state.servers).has(channelId) ||
      (threadParent !== undefined && serverChannelIds(state.servers).has(threadParent))
    ) {
      // In a muted server or channel the counter is already only of what's yours (an
      // `@everyone` doesn't add up, docs/02): it counts the same.
      total += readState.mentionCount;
      continue;
    }
    // In private the number is of messages: a muted conversation calls for nothing.
    const conversation = conversationById(state.privateChannels, channelId);
    // A message request (R2) has no counter: it waits in Requests, without calling.
    if (
      conversation &&
      !inRequests(conversation) &&
      !isMutedNow(state.mutedGuilds?.[conversation.guildId], now)
    ) {
      total += readState.mentionCount;
    }
  }
  return total;
}

/**
 * What asks you to come back: mentions and unread private messages. It's the taskbar number on
 * desktop and the tab title's in the browser (the web's tab-title.ts), not every message of
 * every channel.
 *
 * In private each message already adds to its counter; an unread conversation without a
 * number (a call notice) counts once, so that it doesn't stay at zero.
 */
export function pendingAttention(state: PendingSource, now: number = Date.now()): number {
  const withoutNumber = state.privateChannels.filter(
    (c) =>
      !inRequests(c) &&
      hasUnread(c, state.readStates[c.channelId]) &&
      !state.readStates[c.channelId]?.mentionCount &&
      !isMutedNow(state.mutedGuilds?.[c.guildId], now),
  ).length;
  return withoutNumber + visibleMentions(state, now);
}

/** A private conversation with something unread, as it shows on the rail. */
export interface UnreadPrivateChannel {
  readonly channelId: string;
  /** Unread messages. Zero if it's not known how many (a system notice). */
  readonly messages: number;
}

/**
 * How many fit on the rail below the direct messages. With more, they'd push the servers out
 * of view, and the rest are still in the direct messages list.
 */
export const MAX_RAIL_PRIVATE_CHANNELS = 5;

/**
 * The unread private conversations that go on the rail: the most recent first and without the
 * open one, which is being read, nor the muted ones (docs/03, muting): they're still in
 * the direct messages list, dimmed.
 */
export function unreadPrivateChannels(
  channels: readonly PrivateChannel[],
  readStates: Readonly<Record<string, ReadState>>,
  open: string | null = null,
  limit = MAX_RAIL_PRIVATE_CHANNELS,
  muted: Readonly<Record<string, number>> = {},
  now: number = Date.now(),
): UnreadPrivateChannel[] {
  return (
    channels
      .filter(
        (channel) =>
          channel.channelId !== open &&
          // Message requests (R2) don't go on the rail: they wait in Requests.
          !inRequests(channel) &&
          hasUnread(channel, readStates[channel.channelId]) &&
          !isMutedNow(muted[channel.guildId], now),
      )
      // The same order as the direct messages list (`ordenDeConversaciones`): both have a last
      // message, without it there'd be nothing unread.
      .sort((a, b) => newestFirst(lastActivityOf(a), lastActivityOf(b)))
      .slice(0, limit)
      .map((channel): UnreadPrivateChannel => ({
        channelId: channel.channelId,
        messages: readStates[channel.channelId]?.mentionCount ?? 0,
      }))
  );
}

/**
 * The same, as a fine subscription.
 *
 * The selector returns a text and not the list: Zustand compares with `Object.is`, and that
 * way the rail only repaints when which conversations show or their number changes, not with
 * every presence or every server message.
 */
export function useUnreadPrivateChannels(open: string | null): readonly UnreadPrivateChannel[] {
  const key = useGatewayStore((state) =>
    unreadPrivateChannels(
      state.privateChannels,
      state.readStates,
      open,
      MAX_RAIL_PRIVATE_CHANNELS,
      state.mutedGuilds,
    )
      .map((unread) => `${unread.channelId}:${String(unread.messages)}`)
      .join(','),
  );

  return useMemo(
    () =>
      key === ''
        ? []
        : key.split(',').map((part): UnreadPrivateChannel => {
            const [channelId = '', messages = '0'] = part.split(':');
            return { channelId, messages: Number(messages) };
          }),
    [key],
  );
}

/**
 * The direct messages list order, in its two sections: the pinned ones, the last one you
 * pinned on top, and the rest from the most recent last message to the oldest
 * (`orderWithPinned`), as a fine subscription.
 *
 * It's sorted once for each new list of conversations or pinned ones, not for each component
 * nor for each presence: the result is kept against what it came out of. And the selector
 * returns a text, so the list only repaints when **the order** changes: a message in the one
 * already on top repaints its row and nothing else, and in a pinned one, not even that.
 */
let cachedOrder: {
  readonly of: readonly PrivateChannel[];
  readonly pinned: Readonly<Record<string, number>>;
  readonly key: string;
} | null = null;

function orderKey(
  channels: readonly PrivateChannel[],
  pinned: Readonly<Record<string, number>>,
): string {
  if (cachedOrder?.of !== channels || cachedOrder.pinned !== pinned) {
    // Your message requests (R2) aren't in the list: they're in Requests (`useMessageRequests`).
    const order = orderWithPinned(
      channels.filter((channel) => !inRequests(channel)),
      pinned,
    );
    cachedOrder = {
      of: channels,
      pinned,
      key: `${order.pinned.join(',')}|${order.rest.join(',')}`,
    };
  }
  return cachedOrder.key;
}

export function useConversationOrder(): DmListOrder {
  const key = useGatewayStore((state) =>
    orderKey(state.privateChannels, state.pinnedConversations),
  );
  return useMemo((): DmListOrder => {
    const [pinned = '', rest = ''] = key.split('|');
    return {
      pinned: pinned === '' ? [] : pinned.split(','),
      rest: rest === '' ? [] : rest.split(','),
    };
  }, [key]);
}

/**
 * Your message requests (Klang 0.0.28, R2) that have something to show: DMs in your requests with
 * at least one message, the most recent first. An empty one (someone opened it and never wrote)
 * isn't anywhere. As a text-keyed fine subscription, like the list's order.
 */
let cachedRequests: { readonly of: readonly PrivateChannel[]; readonly key: string } | null = null;

function requestsKey(channels: readonly PrivateChannel[]): string {
  if (cachedRequests?.of !== channels) {
    cachedRequests = {
      of: channels,
      key: messageRequestsOf(channels).join(','),
    };
  }
  return cachedRequests.key;
}

/** The ids of the message requests to show, the most recent first (pure, for the tests). */
export function messageRequestsOf(channels: readonly PrivateChannel[]): string[] {
  return channels
    .filter((channel) => inRequests(channel) && channel.lastMessageId != null)
    .sort((a, b) => newestFirst(lastActivityOf(a), lastActivityOf(b)))
    .map((channel) => channel.channelId);
}

export function useMessageRequests(): readonly string[] {
  const key = useGatewayStore((state) => requestsKey(state.privateChannels));
  return useMemo(() => (key === '' ? [] : key.split(',')), [key]);
}

/**
 * The calls without the ones in your message requests (R2): a stranger's call in a request doesn't
 * ring or show its notice, like their messages don't sound. The same object if there's none.
 */
export function callsOutsideRequests(
  calls: Readonly<Record<string, Call>>,
  channels: readonly PrivateChannel[],
): Readonly<Record<string, Call>> {
  const kept = Object.entries(calls).filter(
    ([channelId]) => !inRequests(conversationById(channels, channelId)),
  );
  return kept.length === Object.keys(calls).length ? calls : Object.fromEntries(kept);
}

export function useCallsOutsideRequests(): Readonly<Record<string, Call>> {
  const calls = useGatewayStore((state) => state.calls);
  const channels = useGatewayStore((state) => state.privateChannels);
  return useMemo(() => callsOutsideRequests(calls, channels), [calls, channels]);
}

/** Whether this conversation is pinned, for its row and its menu and nothing else. */
export function useIsConversationPinned(guildId: string | undefined): boolean {
  return useGatewayStore((state) =>
    guildId === undefined ? false : guildId in state.pinnedConversations,
  );
}

/**
 * How many of the ones in your list you have pinned: the API enforces the cap, and with this
 * the menu doesn't offer pinning the eleventh only for it to be undone afterwards.
 */
export function pinnedCount(
  state: Pick<GatewayState, 'privateChannels'> & PinnedConversationsState,
): number {
  return state.privateChannels.filter((channel) => channel.guildId in state.pinnedConversations)
    .length;
}

/** The conversations by id, once for each new list: each row looks up its own. */
let cachedIndex: {
  readonly of: readonly PrivateChannel[];
  readonly byId: ReadonlyMap<string, PrivateChannel>;
} | null = null;

export function conversationById(
  channels: readonly PrivateChannel[],
  channelId: string | null,
): PrivateChannel | null {
  if (channelId === null) return null;
  if (cachedIndex?.of !== channels) {
    cachedIndex = {
      of: channels,
      byId: new Map(channels.map((channel) => [channel.channelId, channel])),
    };
  }
  return cachedIndex.byId.get(channelId) ?? null;
}

/** Whether a conversation has something unread, for its row and nothing else. */
export function useConversationUnread(channelId: string): boolean {
  return useGatewayStore((state) => {
    const channel = conversationById(state.privateChannels, channelId);
    return channel ? hasUnread(channel, state.readStates[channelId]) : false;
  });
}

/**
 * A person's current status (what `usePresence` gives), subscribed only to them: someone else
 * connecting doesn't repaint their row.
 */
export function useStatusOf(
  user: { readonly id: string; readonly status: PresenceStatus } | undefined,
): PresenceStatus | undefined {
  return useGatewayStore((state) => {
    if (!user) return undefined;
    const current = state.presences[user.id] ?? user.status;
    return current === 'invisible' ? 'offline' : current;
  });
}

/**
 * A person's current status, not the one that came inside their copy.
 *
 * The copy that travels with a message or a conversation froze at the moment it was sent;
 * what counts is the last PRESENCE_UPDATE. Whoever goes invisible shows as offline, which is
 * what they ask for when choosing it.
 */
export function usePresence(): (user: { id: string; status: PresenceStatus }) => PresenceStatus {
  const presences = useGatewayStore(selectPresences);

  return (user) => {
    const current = presences[user.id] ?? user.status;
    return current === 'invisible' ? 'offline' : current;
  };
}

/**
 * What a person is playing now, or null. Fine subscription: a person's row only repaints when
 * their game changes, not with anyone else's nor with the presences.
 */
export function useActivity(userId: string | undefined): Activity | null {
  return useGatewayStore((state) =>
    userId === undefined ? null : (state.activities[userId] ?? null),
  );
}

/**
 * What a person's custom status is now (Klang 0.0.28, P1), or null: the one of their most visible
 * path (R6), like their status and game; yours, your own. Fine subscription: only their row
 * repaints. One that has expired is hidden by the store's clock (`customStatusNow`), even if the
 * notice that clears it never arrives.
 */
export function useCustomStatus(userId: string | undefined): CustomStatus | null {
  return useGatewayStore((state) => customStatusOf(state, userId));
}

/** The custom status `useCustomStatus` gives, outside React. */
export function customStatusOf(
  state: Pick<GatewayData, 'user' | 'presencePaths' | 'ownCustomStatus' | 'customStatusNow'>,
  userId: string | undefined,
): CustomStatus | null {
  if (userId === undefined) return null;
  const status =
    userId === state.user?.id
      ? state.ownCustomStatus
      : (() => {
          const paths = state.presencePaths[userId];
          return paths ? (mostVisiblePresence(paths)?.customStatus ?? null) : null;
        })();
  return liveCustomStatus(status, state.customStatusNow);
}

/** Every custom status in the store, yours included, for the expiry clock. */
function* allCustomStatuses(
  state: Pick<GatewayData, 'presencePaths' | 'ownCustomStatus'>,
): Generator<CustomStatus | null> {
  yield state.ownCustomStatus;
  for (const paths of Object.values(state.presencePaths)) {
    for (const presence of Object.values(paths)) yield presence.customStatus;
  }
}

// The expiry clock: one timer for the soonest custom status to expire, of everyone's. When it
// fires the clock moves to now, and every row whose status is over hides it.
const scheduleStatusExpiry = createExpiryScheduler(() => {
  useGatewayStore.setState({ customStatusNow: Date.now() });
});
useGatewayStore.subscribe((state, previous) => {
  if (
    state.presencePaths === previous.presencePaths &&
    state.ownCustomStatus === previous.ownCustomStatus &&
    state.customStatusNow === previous.customStatusNow
  ) {
    return;
  }
  scheduleStatusExpiry(nextExpiryAfter(allCustomStatuses(state), state.customStatusNow));
});

/**
 * A person with their current profile on top of the copy we have of them.
 *
 * The copy that travels with a message, a member or a conversation stayed as it was when it
 * loaded; if their name, avatar or bio changed afterwards, what counts is what's in
 * `perfiles`. It subscribes only to that person: someone else's change doesn't repaint whoever
 * uses it. It returns the same copy if there's nothing on top.
 */
export function useProfile<T extends PublicProfile>(copy: T): T;
export function useProfile<T extends PublicProfile>(
  copy: T | null | undefined,
): T | null | undefined;
export function useProfile<T extends PublicProfile>(
  copy: T | null | undefined,
): T | null | undefined {
  // A profile equal to the copy is like having nothing on top, and it's selected as such:
  // otherwise, the READY (which brings everyone) repainted at once every row of the
  // conversation even if none was going to change, right when dragging starts.
  const live = useGatewayStore((state) => {
    const profile = copy ? state.profiles[copy.id] : undefined;
    return profile && copy && !sameProfile(copy, profile) ? profile : undefined;
  });
  return useMemo(() => withLiveProfile(copy, live), [copy, live]);
}

/** The same, outside React (when mounting a notice, when opening a profile). */
export function liveProfile<T extends PublicProfile>(copy: T): T {
  return withLiveProfile(copy, useGatewayStore.getState().profiles[copy.id]) ?? copy;
}

const NO_PROFILES: readonly (PublicProfile | undefined)[] = [];

/**
 * A DM or a group with the people inside as they are now: from there come its name (without a
 * name of its own, those of the people inside), its avatar and its list of people. It
 * subscribes only to those people, with shallow comparison: someone else's doesn't repaint it.
 */
export function useLiveConversation(channel: PrivateChannel | null): PrivateChannel | null {
  const live = useGatewayStore(
    useShallow((state) =>
      channel ? channel.recipients.map((user) => state.profiles[user.id]) : NO_PROFILES,
    ),
  );
  return useMemo(() => {
    if (!channel) return null;
    const recipients = channel.recipients.map(
      (user, index) => withLiveProfile(user, live[index]) ?? user,
    );
    const changed = recipients.some((user, index) => user !== channel.recipients[index]);
    return changed ? { ...channel, recipients } : channel;
  }, [channel, live]);
}

function withLiveProfile<T extends PublicProfile>(
  copy: T | null | undefined,
  live: PublicProfile | undefined,
): T | null | undefined {
  if (!copy || !live || sameProfile(copy, live)) return copy;
  return { ...copy, ...live };
}

/** Fine selectors, so that subscribing doesn't drag the whole store along. */
export const selectStatus = (state: GatewayState): GatewayStatus => state.status;
export const selectUser = (state: GatewayState): PublicUser | null => state.user;
export const selectRelationships = (state: GatewayState): readonly Relationship[] =>
  state.relationships;
export const selectReadStates = (state: GatewayState): Readonly<Record<string, ReadState>> =>
  state.readStates;
export const selectPresences = (state: GatewayState): Readonly<Record<string, PresenceStatus>> =>
  state.presences;

// --- Servers ---

export const selectServers = (state: GatewayState): readonly Server[] => state.servers;

export function useServer(guildId: string | null): Server | null {
  return useGatewayStore((state) => state.servers.find((server) => server.id === guildId) ?? null);
}

/** Whether a server channel has something unread. The same count as in DMs. */
export function channelHasUnread(
  lastMessageId: string | undefined,
  readState: ReadState | undefined,
): boolean {
  if (lastMessageId === undefined) return false;
  if (!readState?.lastReadMessageId) return true;
  return BigInt(lastMessageId) > BigInt(readState.lastReadMessageId);
}

/**
 * A server's channels with a conversation: the text ones and the voice ones, which also have
 * chat (docs/05). They're the only ones that can have something unread.
 */
function channelsWithMessages(
  state: Pick<GatewayState, 'servers'> & Partial<ThreadsState>,
  guildId: string,
): readonly string[] {
  const channels =
    state.servers
      .find((server) => server.id === guildId)
      ?.channels.filter((channel) => channel.type !== 'category')
      .map((channel) => channel.id) ?? [];
  // And the active threads you follow of those channels (docs/03, threads): they show under
  // their channel with their unreads, and count for the server like it.
  const threads = followedThreadsIn(
    { threads: state.threads ?? {}, followedThreads: state.followedThreads ?? {} },
    guildId,
    new Set(channels),
  );
  return threads.length === 0 ? channels : [...channels, ...threads.map((thread) => thread.id)];
}

/** Where a channel's mute is read: a thread is muted with its channel (docs/02, threads). */
function muteKeyOf(state: Partial<ThreadsState>, channelId: string): string {
  return state.threads?.[channelId]?.parentId ?? channelId;
}

/**
 * Whether a server channel is muted by itself or from above (docs/03, muting): the channel (a
 * thread, with its channel: docs/02, threads) or its category (Klang 0.0.24). `categoryOf`
 * says which category a channel hangs from. Not the server's mute: that one is looked at apart.
 */
function channelMutedFrom(
  state: MuteState & Partial<ThreadsState>,
  categoryOf: (channelId: string) => string | null | undefined,
  channelId: string,
  now: number,
): boolean {
  const own = muteKeyOf(state, channelId);
  if (isMutedNow(state.mutedChannels[channelId], now) || isMutedNow(state.mutedChannels[own], now))
    return true;
  const category = categoryOf(own);
  return category != null && isMutedNow(state.mutedChannels[category], now);
}

/** Which category each channel of a server hangs from, to look it up once per pass. */
function categoriesOf(
  state: Pick<GatewayState, 'servers'>,
  guildId: string,
): (channelId: string) => string | null | undefined {
  const channels = state.servers.find((server) => server.id === guildId)?.channels ?? [];
  const parents = new Map(channels.map((channel) => [channel.id, channel.parentId]));
  return (channelId) => parents.get(channelId);
}

/**
 * Whether a server has something unread in some channel.
 *
 * It returns a boolean and not an object on purpose: Zustand compares with `Object.is`, and
 * that way the rail icon only repaints when the result changes, not with every message that
 * arrives in that server.
 */
export function useServerUnread(guildId: string): boolean {
  return useGatewayStore((state) => serverHasUnread(state, guildId));
}

/**
 * The same, outside React. A muted server doesn't show as unread, nor does a muted channel
 * (docs/03, muting): their mentions go apart, with their number.
 */
export function serverHasUnread(
  state: Pick<GatewayState, 'servers' | 'lastMessages' | 'readStates'> &
    MuteState &
    Partial<ThreadsState>,
  guildId: string,
  now: number = Date.now(),
): boolean {
  if (isMutedNow(state.mutedGuilds[guildId], now)) return false;
  // Only with something muted is it worth knowing the categories.
  const categoryOf =
    Object.keys(state.mutedChannels).length === 0 ? () => null : categoriesOf(state, guildId);
  return channelsWithMessages(state, guildId).some(
    (channelId) =>
      !channelMutedFrom(state, categoryOf, channelId, now) &&
      channelHasUnread(state.lastMessages[channelId], state.readStates[channelId]),
  );
}

/** How many mentions wait for you in a server, adding up its channels. */
export function useServerMentions(guildId: string): number {
  return useGatewayStore((state) =>
    channelsWithMessages(state, guildId).reduce(
      (total, channelId) => total + (state.readStates[channelId]?.mentionCount ?? 0),
      0,
    ),
  );
}

/**
 * Whether a message mentions you: by your name, by one of your roles or everyone. With the
 * server or the channel muted, `@everyone` doesn't count: the same as the
 * API adds up (`mentionClaimsYou`, docs/02).
 */
export function mentionsMe(
  message: Pick<Message, 'mentionUserIds' | 'mentionRoleIds' | 'mentionsEveryone'>,
  userId: string | undefined,
  myRoles: readonly string[],
  muted = false,
): boolean {
  if (userId === undefined) return false;
  return mentionClaimsYou(
    {
      direct: message.mentionUserIds.includes(userId),
      byRole: message.mentionRoleIds.some((roleId) => myRoles.includes(roleId)),
      general: message.mentionsEveryone,
    },
    muted,
  );
}

// --- Mutes (docs/03, muting) ---

/** Until when something is muted (`Infinity`: endless), or undefined if it isn't. */
export function muteUntil(
  state: MuteState,
  scope: MuteScope,
  id: string,
  now: number = Date.now(),
): number | undefined {
  const until = (scope === 'guild' ? state.mutedGuilds : state.mutedChannels)[id];
  return isMutedNow(until, now) ? until : undefined;
}

/**
 * Whether a server channel's message arrives muted: the server, the channel or its category
 * (Klang 0.0.24) are muted; in a thread, also its channel and that one's category (docs/02,
 * threads). It's what decides what sounds and what adds up, as the API counts
 * (`countMentions`).
 */
export function isMuted(
  state: MuteState & Pick<GatewayState, 'servers'> & Partial<ThreadsState>,
  guildId: string,
  channelId: string,
  now: number = Date.now(),
): boolean {
  if (isMutedNow(state.mutedGuilds[guildId], now)) return true;
  if (Object.keys(state.mutedChannels).length === 0) return false;
  return channelMutedFrom(state, categoriesOf(state, guildId), channelId, now);
}

/**
 * Your notification level for a server (docs/03, notification level; Klang 0.0.24): what
 * isn't stored is "only mentions".
 */
export function notificationLevelOf(
  state: NotificationLevelsState,
  guildId: string,
): NotificationLevel {
  return state.notificationLevels[guildId] ?? 'mentions';
}

/** The same, as a fine subscription: a string, it only changes when the level changes. */
export function useNotificationLevel(guildId: string): NotificationLevel {
  return useGatewayStore((state) => notificationLevelOf(state, guildId));
}

/** Until when, as a fine subscription: a number, it only changes if the mute changes. */
export function useMuteUntil(scope: MuteScope, id: string | null): number | undefined {
  return useGatewayStore((state) => (id === null ? undefined : muteUntil(state, scope, id)));
}

/** Whether a guild (a server, a DM or a group) is muted. Boolean: fine. */
export function useGuildMuted(guildId: string | null | undefined): boolean {
  return useGatewayStore((state) => guildId != null && isMutedNow(state.mutedGuilds[guildId]));
}

/**
 * Whether a server channel is muted itself or by its category (`categoryId`, Klang 0.0.24),
 * not because of its server. Boolean: fine.
 */
export function useChannelMuted(channelId: string, categoryId?: string | null): boolean {
  return useGatewayStore(
    (state) =>
      isMutedNow(state.mutedChannels[channelId]) ||
      (categoryId != null && isMutedNow(state.mutedChannels[categoryId])),
  );
}

/**
 * Whether a `GUILD_MEMBERS_CHUNK` is a page, the only kind that moves the cursor: not a search,
 * nor who is online, nor some people by id (0.0.32). A gateway from before 0.0.32 answers those
 * two with the first page, without the marks: for the cursor, a page is what it is.
 */
export function isMembersPage(
  chunk: Pick<GuildMembersChunkPayload, 'query' | 'online' | 'userIds'>,
): boolean {
  return chunk.query === null && chunk.online !== true && chunk.userIds === undefined;
}

const NO_MEMBERS: Readonly<Record<string, GuildMember>> = {};

export function useMembers(guildId: string): Readonly<Record<string, GuildMember>> {
  return useGatewayStore((state) => state.members[guildId] ?? NO_MEMBERS);
}

/** The members cursor: `undefined` if never requested, `null` if they're all here. */
export function useMembersCursor(guildId: string): string | null | undefined {
  return useGatewayStore((state) =>
    guildId in state.membersCursor ? state.membersCursor[guildId] : undefined,
  );
}

/** Whether a specific channel has something unread. Boolean: the row only repaints if it changes. */
export function useChannelUnread(channelId: string): boolean {
  return useGatewayStore((state) =>
    channelHasUnread(state.lastMessages[channelId], state.readStates[channelId]),
  );
}

export function useChannelMentions(channelId: string): number {
  return useGatewayStore((state) => state.readStates[channelId]?.mentionCount ?? 0);
}

/**
 * A channel's ticket, if it is one (docs/02, tickets). The same object while it doesn't
 * change: the row only repaints when its ticket changes.
 */
export function useChannelTicket(channelId: string): ChannelTicket | undefined {
  return useGatewayStore((state) => state.channelTickets[channelId]);
}

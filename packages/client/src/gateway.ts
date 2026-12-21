/**
 * The gateway client.
 *
 * It keeps a connection alive and makes sure the user doesn't notice the drops: it beats,
 * resumes where it was and retries with growing patience. Everything that arrives is poured
 * into the Zustand store and the message cache; no component talks to the socket.
 *
 * What each app does on top (the web's sounds and system notifications, its settings screens,
 * its panels) comes in through `GatewayEffects`: the client first, then the app. The socket,
 * the network and the window come from the platform (platform.ts).
 *
 * The client **never** polls: what changes arrives through here.
 */
import {
  CloseCode,
  GATEWAY_RATE_LIMITS,
  GatewayEvent,
  HEARTBEAT_INTERVAL,
  Opcode,
  RESUME_BUFFER_TTL_SECONDS,
  canResumeAfter,
  shouldReconnect,
  type CallDeletePayload,
  type CallPayload,
  type ClientActivity,
  type PresenceUpdatePayload,
  type UserGuildPrivacyUpdatePayload,
  type UserProfileUpdatePayload,
  type UserSettingsUpdatePayload,
  type MessageAckBulkPayload,
  type MessageAckPayload,
  type MessageReactionRemoveAllPayload,
  type MessageReactionRemoveEmojiPayload,
  type GuildMembersChunkPayload,
  type GuildEmojisUpdatePayload,
  type GuildStickersUpdatePayload,
  type VoiceChannelStatusUpdatePayload,
  type ChannelTicketUpdatePayload,
  type GuildTierUpdatePayload,
  type MessageDeleteBulkPayload,
  type ReadyPayload,
  type ClientVoiceStateUpdate,
  type RequestMembersPayload,
  type CameraQualityWarningPayload,
  type CameraRevokedPayload,
  type ScreenShareQualityWarningPayload,
  type ScreenShareRevokedPayload,
} from '@klang/protocol';
import {
  consumeLocal,
  fullLocalBucket,
  type Bucket,
  type GuildMember,
  type Message,
  type PublicUser,
  type QualityReportSource,
  type Relationship,
  type Server,
  type ServerMeta,
  type Thread,
  type ThreadDeletePayload,
  type ThreadMemberUpdatePayload,
  type UserStatus,
  type VoiceState,
  type VoiceStateEvent,
} from '@klang/shared';
import type { QueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { deviceHeader } from './device.js';
import {
  conversationById,
  inRequests,
  isMuted,
  mentionsMe,
  useGatewayStore,
  type PrivateChannel,
} from './gateway-store.js';
import { MemberLookups } from './member-lookups.js';
import {
  applyReaction,
  bumpUnknownThread,
  catchUpWithReady,
  detachThread,
  closeCallMessage,
  markDeleted,
  dropMessage,
  removeMessageReactions,
  isReactionInFlight,
  receiveMessage,
  updateMessage,
} from './messages.js';
import {
  SOCKET_OPEN,
  requireClientConfig,
  type GatewaySocket,
  type Unsubscribe,
} from './platform.js';
import { applyReactor, knownReactor, clearReactors } from './reactions.js';

/**
 * The cap on status changes per connection that the gateway applies (docs/03). The name is the
 * server's bucket name (it goes in its Valkey key there); here it's only local.
 */
const STATUS_QUOTA: Bucket = { name: 'presence', ...GATEWAY_RATE_LIMITS.presence };

/** A channel's last message as the store knows it: a server's channel or a conversation. */
function lastMessageOf(channelId: string): string | undefined {
  const state = useGatewayStore.getState();
  return (
    state.lastMessages[channelId] ??
    conversationById(state.privateChannels, channelId)?.lastMessageId ??
    undefined
  );
}

function sameGame(a: ClientActivity | null, b: ClientActivity | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.name === b.name &&
      a.gameId === b.gameId &&
      a.startedAt === b.startedAt)
  );
}

/** From 1 s to 60 s, as docs/03 says. Never an immediate reconnection in a loop. */
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

/**
 * What's waited for the `HEARTBEAT_ACK` before taking the connection as dead.
 *
 * The gateway answers instantly: 10 s is a very bad network or none. Waiting for the next
 * heartbeat, as before, meant up to 80 s with the app looking connected after opening the
 * laptop, without anything arriving.
 */
export const ACK_TIMEOUT_MS = 10_000;

/**
 * What a ready connection has to hold for the wait to start again from zero. If it drops
 * right after connecting, the wait keeps growing each time: otherwise, something that knocks
 * it down at once would make it reconnect in a loop every second.
 */
const STABLE_MS = 10_000;

interface ServerFrame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

export interface GatewayTicket {
  readonly token: string;
}

/**
 * Asks the API for a one-use ticket to identify with (docs/01, connecting to the gateway), with
 * the device mark: the session that doesn't have it yet takes it here (docs/02).
 */
export function requestGatewayTicket(): Promise<GatewayTicket> {
  return api.post<GatewayTicket>('/api/v1/gateway/ticket', {}, deviceHeader());
}

/**
 * Wait before attempt `attempt`, with jitter.
 *
 * The jitter isn't decoration: without it, if the gateway restarts, all the clients come back
 * at exactly the same time and knock it down again.
 */
export function backoffDelay(attempt: number, random: number = Math.random()): number {
  const exponential = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return Math.round(exponential * (0.5 + random * 0.5));
}

/**
 * The warning or the revocation of my screen or my camera (`fuente`, since 0.0.18), as they
 * arrive from the gateway. The camera ones carry the same as the screen ones.
 */
export type ScreenNotice =
  | {
      readonly kind: 'warning';
      readonly source: QualityReportSource;
      readonly data: ScreenShareQualityWarningPayload;
    }
  | {
      readonly kind: 'revoked';
      readonly source: QualityReportSource;
      readonly data: ScreenShareRevokedPayload;
    };

/**
 * What the app does with what arrives, beyond the store and the message cache, which the client
 * keeps itself. Everything is optional: an app without system notifications doesn't put
 * `onNotifiableMessage`, and one without a settings screen ignores `SESSIONS_UPDATE`.
 *
 * The order is always the same: `beforeEvent`, the client (store, cache, and the named effects
 * at their point), then `onEvent`. So whoever reads the store from `onEvent` already sees the
 * event applied.
 */
export interface GatewayEffects {
  /**
   * The `HELLO`, with the oldest web version the gateway accepts (docs/03, HELLO): the web
   * reloads when it's too old.
   */
  readonly onHello?: (hello: { readonly minWebVersion?: unknown }) => void;
  /**
   * Every dispatch, **before** the client applies it: what has to be in place first. The web
   * sets here, on `READY`, which instance this is (the plans everything is painted with,
   * docs/14), and recognizes a bot's answer to its command before the message lands.
   */
  readonly beforeEvent?: (event: string, data: unknown, queryClient: QueryClient | null) => void;
  /**
   * A `READY`, once the store has it and the open histories are caught up, and before the voice
   * listeners and the pending status. `afterGap`: a new session after a gap without connection
   * (what changed meanwhile isn't going to arrive: what's cached is stale).
   */
  readonly onReady?: (
    ready: ReadyPayload,
    context: { readonly afterGap: boolean; readonly queryClient: QueryClient | null },
  ) => void;
  /** A relationship this session didn't know (a new friend request): the web notifies it. */
  readonly onNewRelationship?: (relationship: Relationship) => void;
  /**
   * A new message that may ring and notify, once it's in the cache: not one in your message
   * requests (R2), and in a thread only if you follow it or are mentioned (docs/03, threads).
   * Whether it's yours, muted or wanted is for the app to decide.
   */
  readonly onNotifiableMessage?: (
    message: Message,
    server: Server | undefined,
    mine: boolean,
  ) => void;
  /**
   * Every dispatch, after the client has handled its part (the store, the cache), including
   * those it doesn't know: what's only the app's (its caches, its panels) goes here. `READY`
   * too, but its work belongs in `onReady`, which runs before the voice listeners.
   */
  readonly onEvent?: (event: string, data: unknown, queryClient: QueryClient | null) => void;
}

export interface GatewayClientOptions {
  /** How the ticket is asked for; by default, the API's (`requestGatewayTicket`). */
  readonly requestTicket?: () => Promise<GatewayTicket>;
}

export class GatewayClient {
  /**
   * Messages live in the query cache, not in the store: they're server state and paginated.
   * The gateway client needs to be able to write to it.
   */
  private queryClient: QueryClient | null = null;
  private socket: GatewaySocket | null = null;
  /**
   * The three heartbeat timers belong to the current connection and are cleared together when
   * it closes. The first one, with its jitter, used to be left uncleared: each drop left one
   * more heartbeat alive, and when the computer woke up they all fired at once, the second
   * thought the first had had no answer and cut again.
   */
  private firstBeat: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Pending while a `HEARTBEAT_ACK` is awaited; if it expires, the connection is dead. */
  private ackDeadline: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private sessionId: string | null = null;
  private seq = 0;
  private attempt = 0;
  private stopped = false;
  /** Closed by `pause`, with the session kept: `unpause` opens it again. */
  private paused = false;
  /** When the last frame arrived: beyond the gateway's buffer, resuming isn't valid. */
  private lastFrame = 0;
  /** Since when the current connection is ready (null: it isn't). */
  private readySince: number | null = null;
  /** Whether there was already a READY: the next one is a new session after a gap without connection. */
  private hadReady = false;
  /** The network and foreground listeners, set once (`connect`). */
  private platformListeners: readonly Unsubscribe[] | null = null;
  /**
   * Each opening carries its number. Asking for the ticket is asynchronous: if meanwhile it's
   * closed and opened again (StrictMode, or signing out and in with another account), the old
   * opening can't open a second socket that would deliver every event twice.
   */
  private opening = 0;

  /** Whether the current connection has already received its READY or its RESUMED. */
  private ready = false;
  /** The chosen status still to be sent, and this connection's op 3 quota. */
  private statusToSend: UserStatus | null = null;
  /**
   * The game the desktop sees and the one still to be sent (`undefined`: nothing). It travels
   * in the same op 3 as the status and shares its quota; it's sent again after each READY or
   * RESUMED, because the new connection doesn't know it.
   */
  private activity: ClientActivity | null = null;
  private activityToSend: ClientActivity | null | undefined = undefined;
  private statusWait: ReturnType<typeof setTimeout> | null = null;
  private statusQuota = fullLocalBucket(STATUS_QUOTA, Date.now());

  /** Member searches waiting for their answer, by `nonce`. */
  private searches = new Map<string, (members: GuildMember[]) => void>();
  private nextNonce = 0;

  /**
   * The member lists already asked for on this connection (`loadMembers`): once per server
   * until its first page arrives, which leaves its cursor in the store.
   */
  private membersRequested = new Set<string>();
  /** The `nonce` of each request for who is online still unanswered. */
  private onlineNonces = new Set<string>();
  /**
   * Whether this connection's gateway is from before 0.0.32: it answered `online` with a page.
   * Then nobody is requested by id either (it would answer the first page again each time).
   */
  private membersLegacy = false;
  /** Who came online without being loaded, waiting to be requested by id (member-lookups.ts). */
  private readonly lookups = new MemberLookups();
  private lookupTimer: ReturnType<typeof setTimeout> | null = null;

  /** Whoever wants to hear about voice changes and each READY: the voice module. */
  private voiceListeners = new Set<(event: VoiceStateEvent, previous?: VoiceState) => void>();
  private readyListeners = new Set<() => void>();
  /** Whoever wants to hear about my screen's warning and revocation (docs/05): the voice module. */
  private screenListeners = new Set<(notice: ScreenNotice) => void>();

  private readonly requestTicket: () => Promise<GatewayTicket>;

  constructor(
    private readonly effects: GatewayEffects = {},
    options: GatewayClientOptions = {},
  ) {
    this.requestTicket = options.requestTicket ?? requestGatewayTicket;
  }

  /** The gateway session: voice belongs to a session, not to a person. */
  get session(): string | null {
    return this.sessionId;
  }

  /**
   * Op 3: your status (online, idle, do not disturb, invisible). It's painted at once and
   * sent; the server stores it and tells the others and your other tabs.
   *
   * The gateway cuts the connection of whoever sends more than 5 every 20 s (docs/03): instead
   * of getting there, if it's changed very often it waits for quota and sends only the last
   * one. Without a connection it's kept and goes out after the next READY, which otherwise
   * would bring the previous one and undo it.
   */
  setOwnStatus(status: UserStatus): void {
    useGatewayStore.getState().onOwnStatus(status);
    this.statusToSend = status;
    this.sendStatus();
  }

  /**
   * The game you have open, or null (the desktop detection sends it, and only when it
   * changes). The server decides whether the others see it (docs/03, games).
   */
  setActivity(activity: ClientActivity | null): void {
    if (sameGame(activity, this.activity)) return;
    this.activity = activity;
    this.activityToSend = activity;
    this.sendStatus();
  }

  /**
   * The connection is now ready. If a status was chosen without connection, the READY has just
   * brought the previous one: the chosen one is painted again and sent. And the game, if there
   * is one, goes again: the new connection doesn't know it (if it already had it, the gateway
   * announces nothing).
   */
  private onUpToDate(): void {
    this.ready = true;
    if (this.activity !== null) this.activityToSend = this.activity;
    if (this.statusToSend !== null) {
      useGatewayStore.getState().onOwnStatus(this.statusToSend);
    }
    this.sendStatus();
  }

  private sendStatus(): void {
    const hasSomething = this.statusToSend !== null || this.activityToSend !== undefined;
    if (!hasSomething || this.statusWait !== null) return;
    if (this.socket?.readyState !== SOCKET_OPEN || !this.ready) return;

    if (!consumeLocal(this.statusQuota, STATUS_QUOTA, Date.now())) {
      this.statusWait = setTimeout(
        () => {
          this.statusWait = null;
          this.sendStatus();
        },
        (STATUS_QUOTA.windowSeconds / STATUS_QUOTA.capacity) * 1000,
      );
      return;
    }

    this.send({
      op: Opcode.PRESENCE_UPDATE,
      d: {
        ...(this.statusToSend === null ? {} : { status: this.statusToSend }),
        ...(this.activityToSend === undefined ? {} : { activity: this.activityToSend }),
      },
    });
    this.statusToSend = null;
    this.activityToSend = undefined;
  }

  /** Op 4: join, change, mute yourself or leave a voice channel. */
  updateVoiceState(request: ClientVoiceStateUpdate): void {
    this.send({ op: Opcode.VOICE_STATE_UPDATE, d: request });
  }

  subscribeVoice(listener: (event: VoiceStateEvent, previous?: VoiceState) => void): () => void {
    this.voiceListeners.add(listener);
    return () => {
      this.voiceListeners.delete(listener);
    };
  }

  /**
   * The server warns that my screen (or my camera) goes above my plan, or revokes it (docs/05,
   * enforced screen share quality and enforced camera quality).
   */
  subscribeScreenNotices(listener: (notice: ScreenNotice) => void): () => void {
    this.screenListeners.add(listener);
    return () => {
      this.screenListeners.delete(listener);
    };
  }

  /** After a READY (new session), whoever was in voice has to sign up again. */
  subscribeReady(listener: () => void): () => void {
    this.readyListeners.add(listener);
    return () => {
      this.readyListeners.delete(listener);
    };
  }

  attach(queryClient: QueryClient): void {
    this.queryClient = queryClient;
  }

  /** Requests the next page of a server's members. It arrives through the store. */
  requestMembers(request: RequestMembersPayload): void {
    this.send({ op: Opcode.REQUEST_MEMBERS, d: request });
  }

  /**
   * Opens a server's member list: its first page **and** who is online, at once (0.0.32,
   * docs/03), so that the "Online" group is whole from the start and not only with those of the
   * first page. Once per server and connection; nothing if its pages are already here. The rest
   * of the pages are requested with `requestMembers` and the cursor, as before.
   */
  loadMembers(guildId: string): void {
    if (this.socket?.readyState !== SOCKET_OPEN || !this.ready) return;
    if (guildId in useGatewayStore.getState().membersCursor) return;
    if (this.membersRequested.has(guildId)) return;
    this.membersRequested.add(guildId);
    this.requestMembers({ guildId });
    const nonce = `o${String(++this.nextNonce)}`;
    this.onlineNonces.add(nonce);
    this.requestMembers({ guildId, online: true, nonce });
  }

  /**
   * Someone shown connected in these servers (a `PRESENCE_UPDATE`): in those whose list is open
   * and that don't have them loaded, they're noted to be requested by id. Without their row
   * they'd neither show in "Online" nor count.
   */
  private noteUnloaded(userId: string, guildIds: readonly string[]): void {
    if (this.membersLegacy || guildIds.length === 0) return;
    const state = useGatewayStore.getState();
    if (userId === state.user?.id) return;
    const now = Date.now();
    let noted = false;
    for (const guildId of guildIds) {
      if (!(guildId in state.membersCursor) || state.members[guildId]?.[userId]) continue;
      this.lookups.add(guildId, userId, now);
      noted = true;
    }
    if (noted) this.scheduleLookups(now);
  }

  private scheduleLookups(now: number): void {
    if (this.lookupTimer !== null) return;
    const wait = this.lookups.wait(now);
    if (wait === null) return;
    this.lookupTimer = setTimeout(() => {
      this.lookupTimer = null;
      this.sendLookups();
    }, wait);
  }

  /** The noted ones that may go out now, without whoever has arrived meanwhile. */
  private sendLookups(): void {
    if (this.socket?.readyState !== SOCKET_OPEN || !this.ready || this.membersLegacy) return;
    const now = Date.now();
    const state = useGatewayStore.getState();
    for (const { guildId, userIds } of this.lookups.take(now)) {
      if (!(guildId in state.membersCursor)) continue;
      const missing = userIds.filter((id) => !state.members[guildId]?.[id]);
      if (missing.length > 0) this.requestMembers({ guildId, userIds: missing });
    }
    this.scheduleLookups(now);
  }

  /** The member requests belong to a connection (and to a `READY`): they go with it. */
  private resetMemberRequests(): void {
    this.membersRequested.clear();
    this.onlineNonces.clear();
    this.membersLegacy = false;
    this.lookups.clear();
    if (this.lookupTimer) clearTimeout(this.lookupTimer);
    this.lookupTimer = null;
  }

  /**
   * Searches members by the start of the name, for the mentions autocomplete.
   *
   * It answers with whatever arrives in the `GUILD_MEMBERS_CHUNK` back, recognized by its
   * `nonce`. If it doesn't arrive within a second —without connection, for example— it
   * resolves empty: the autocomplete keeps working with what's already loaded.
   */
  searchMembers(guildId: string, query: string): Promise<GuildMember[]> {
    const nonce = `b${String(++this.nextNonce)}`;

    return new Promise((resolve) => {
      const deadline = setTimeout(() => {
        this.searches.delete(nonce);
        resolve([]);
      }, 1000);

      this.searches.set(nonce, (members) => {
        clearTimeout(deadline);
        resolve(members);
      });
      this.requestMembers({ guildId, query, nonce });
    });
  }

  connect(): void {
    this.stopped = false;
    this.paused = false;
    this.listenToPlatform();
    void this.open();
  }

  /**
   * The network and the window (the app, on a phone) tell before the heartbeat. When the
   * network comes back (another wifi, the laptop opened in another house) the retry that was
   * due, which could be a minute away, isn't awaited; when it goes, or when coming back to the
   * app after a long while, the connection is checked with a heartbeat instead of trusting it's
   * still alive.
   */
  private listenToPlatform(): void {
    if (this.platformListeners !== null) return;
    const { platform } = requireClientConfig();
    this.platformListeners = [
      platform.onNetworkChange((online) => {
        this.onNetworkChange(online);
      }),
      platform.onForeground(() => {
        if (Date.now() - this.lastFrame > HEARTBEAT_INTERVAL) this.probe();
      }),
    ];
  }

  private onNetworkChange(online: boolean): void {
    if (this.stopped) return;

    // Without a connection (waiting for the retry, or with an opening hanging from a network
    // that's no longer there): with network, it opens now and from the start of the wait.
    if (this.socket === null) {
      if (!online) return;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.attempt = 0;
      void this.open();
      return;
    }

    this.probe();
  }

  /** A heartbeat now, without waiting for the due one: if it doesn't answer, it reconnects (`beat`). */
  private probe(): void {
    if (this.socket?.readyState !== SOCKET_OPEN || this.readySince === null) return;
    this.beat();
  }

  /** Closing on purpose: it neither reconnects nor keeps the session. */
  disconnect(): void {
    this.stopped = true;
    this.paused = false;
    this.opening++;
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.sessionId = null;
    this.seq = 0;
    this.readySince = null;
    this.hadReady = false;
    // Whatever was left to send belonged to this account: it can't go out with the next one.
    this.statusToSend = null;
    this.activity = null;
    this.activityToSend = undefined;
    if (this.statusWait) clearTimeout(this.statusWait);
    this.statusWait = null;
    this.socket?.close(1000, 'logout');
    this.socket = null;
    useGatewayStore.getState().setStatus('disconnected');
  }

  /**
   * Closing for a while (`unpause` opens again): the phone's app going to the background
   * (docs/19, M2). Without a connection, the server knows the app isn't open and sends its
   * notifications to the phone instead.
   *
   * The session goes with it: coming back is a new `READY`, never a `RESUME`. A clean close
   * tears the session down on the gateway at once (its subscriptions go), so its buffer only
   * holds what was sent before, and the gateway marks it closed: a `RESUME` gets
   * `INVALID_SESSION` (docs/03, "Buffer de RESUME"). Identifying directly saves that round trip.
   * The `READY` brings the state as it is, and as one after a gap, the open channels are asked
   * for again.
   */
  pause(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.paused = true;
    this.sessionId = null;
    this.seq = 0;
    this.opening++;
    this.clearTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ready = false;
    this.readySince = null;
    const socket = this.socket;
    this.socket = null;
    // Any code tears the session down on the gateway: 1000 is only the polite one.
    socket?.close(1000, 'background');
    useGatewayStore.getState().setStatus('disconnected');
  }

  /** Back from `pause`: it opens again at once, with a new session (`pause` says why). */
  unpause(): void {
    if (!this.paused) return;
    this.paused = false;
    this.stopped = false;
    this.attempt = 0;
    void this.open();
  }

  /** The current connection's timers (the reconnect one belongs to none). */
  private clearTimers(): void {
    if (this.firstBeat) clearTimeout(this.firstBeat);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.ackDeadline) clearTimeout(this.ackDeadline);
    this.firstBeat = null;
    this.heartbeatTimer = null;
    this.ackDeadline = null;
    this.resetMemberRequests();
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    const opening = ++this.opening;

    // Beyond the gateway's buffer, the RESUME would end in INVALID_SESSION: after a laptop
    // closed for a good while, it goes straight to a new session and saves the round trip.
    if (this.sessionId && Date.now() - this.lastFrame > RESUME_BUFFER_TTL_SECONDS * 1000) {
      this.sessionId = null;
      this.seq = 0;
    }

    useGatewayStore.getState().setStatus(this.sessionId ? 'resuming' : 'connecting');

    let ticket: GatewayTicket;
    try {
      ticket = await this.requestTicket();
    } catch {
      if (opening !== this.opening) return;
      // Without a ticket there's no possible connection: it retries with the same patience.
      this.scheduleReconnect();
      return;
    }
    // Another opening (or a close) arrived while the ticket was being requested: that one wins.
    if (opening !== this.opening) return;

    const { platform } = requireClientConfig();
    const socket = platform.openSocket(platform.gatewayUrl);
    this.socket = socket;
    // The status-change quota is per connection: a new one starts with its own.
    this.ready = false;
    this.statusQuota = fullLocalBucket(STATUS_QUOTA, Date.now());

    // A network that's no longer there can leave the socket opening for minutes: if the HELLO
    // doesn't arrive in time, it's discarded and tried again.
    this.ackDeadline = setTimeout(() => {
      this.abandon('no HELLO');
    }, ACK_TIMEOUT_MS);

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      this.lastFrame = Date.now();
      this.onFrame(JSON.parse(event.data as string) as ServerFrame, ticket.token);
    });

    socket.addEventListener('close', (event) => {
      // The close of a socket that's no longer the current one (`disconnect` closed it) touches nothing.
      if (this.socket !== socket) return;
      this.onClose(event.code);
    });
  }

  /**
   * Takes the current connection as dead and goes on without it, without waiting for its
   * `close`.
   *
   * With the network down, the browser doesn't report the close until a closing handshake ends
   * that nobody can answer anymore: more than a minute with the app looking connected. The
   * socket is let go (its events no longer touch anything) and it reconnects now.
   */
  private abandon(reason: string): void {
    const socket = this.socket;
    if (!socket) return;

    this.socket = null;
    try {
      socket.close(CloseCode.UNKNOWN_ERROR, reason);
    } catch {
      // It was already closing: it doesn't matter, it's no longer the current one.
    }
    this.onClose(CloseCode.UNKNOWN_ERROR);
  }

  private onFrame(frame: ServerFrame, token: string): void {
    if (frame.s !== undefined) this.seq = frame.s;

    switch (frame.op) {
      case Opcode.HELLO: {
        const { heartbeatInterval, minWebVersion } = frame.d as {
          heartbeatInterval: number;
          minWebVersion?: unknown;
        };
        // Too old for this gateway: the web reloads when it's safe (docs/03, HELLO).
        this.effects.onHello?.({ minWebVersion });
        // The HELLO deadline is met: the heartbeat watches the rest.
        if (this.ackDeadline) clearTimeout(this.ackDeadline);
        this.ackDeadline = null;

        if (this.sessionId) {
          this.send({
            op: Opcode.RESUME,
            d: { token, sessionId: this.sessionId, seq: this.seq },
          });
        } else {
          this.send({ op: Opcode.IDENTIFY, d: { token } });
        }

        this.startHeartbeat(heartbeatInterval);
        return;
      }

      case Opcode.HEARTBEAT_ACK:
        if (this.ackDeadline) clearTimeout(this.ackDeadline);
        this.ackDeadline = null;
        return;

      case Opcode.INVALID_SESSION:
        // The session is no longer valid: it's forgotten and the next round will be a clean IDENTIFY.
        this.sessionId = null;
        this.seq = 0;
        return;

      case Opcode.RECONNECT:
        this.abandon('server asked to reconnect');
        return;

      case Opcode.DISPATCH:
        this.onDispatch(frame);
        return;

      default:
        return;
    }
  }

  /** A dispatch: what the app needs first, the client's part, then the app's (`GatewayEffects`). */
  private onDispatch(frame: ServerFrame): void {
    if (frame.t !== undefined) this.effects.beforeEvent?.(frame.t, frame.d, this.queryClient);
    this.applyDispatch(frame);
    if (frame.t !== undefined) this.effects.onEvent?.(frame.t, frame.d, this.queryClient);
  }

  private applyDispatch(frame: ServerFrame): void {
    const store = useGatewayStore.getState();

    switch (frame.t) {
      case GatewayEvent.READY: {
        const ready = frame.d as ReadyPayload;
        this.sessionId = ready.sessionId;
        this.readySince = Date.now();
        // The store starts the members again: so do the requests for them.
        this.resetMemberRequests();
        // Which instance this is was set before this (`beforeEvent`): in a self install it sets
        // the plans everything is painted with (0.0.30, docs/14).
        store.onReady(ready);
        // A new session after a gap (longer than the buffer keeps, or the gateway restarted):
        // what happened in the channels meanwhile isn't going to arrive. The messages, pins and
        // votes of what's open are requested again; the rest, when opened. The app does the
        // same with what's its own (`onReady`, `afterGap`).
        const afterGap = this.hadReady;
        if (afterGap) {
          void this.queryClient?.invalidateQueries({ queryKey: ['channels'] });
        }
        // The first one: only what was sent between asking for the history and subscribing.
        else if (this.queryClient) void catchUpWithReady(this.queryClient, lastMessageOf);
        this.hadReady = true;
        this.effects.onReady?.(ready, { afterGap, queryClient: this.queryClient });
        for (const listener of this.readyListeners) listener();
        this.onUpToDate();
        return;
      }

      case GatewayEvent.RESUMED:
        this.readySince = Date.now();
        store.setStatus('ready');
        this.onUpToDate();
        return;

      // The "who am I" query is brought up to date by the app, which listens to this.
      case GatewayEvent.USER_UPDATE:
        store.onUserUpdate(frame.d as PublicUser);
        return;

      case GatewayEvent.USER_PROFILE_UPDATE:
        store.onProfile(frame.d as UserProfileUpdatePayload);
        return;

      case GatewayEvent.CHANNEL_CREATE:
        store.onChannelCreate(frame.d as PrivateChannel);
        return;

      case GatewayEvent.CHANNEL_UPDATE:
        store.onChannelUpdate(frame.d as PrivateChannel);
        return;

      case GatewayEvent.CHANNEL_DELETE: {
        const removal = frame.d as { channelId: string; guildId?: string; closed?: true };
        store.onChannelDelete(removal.channelId);
        // Out of a group (not a closed DM, you're still in it): its path stops counting (R6).
        if (removal.guildId !== undefined && removal.closed !== true) {
          store.onPresenceGuildGone(removal.guildId);
        }
        return;
      }

      case GatewayEvent.PRESENCE_UPDATE: {
        // `activity` may be missing if the gateway is from before games.
        const presence = frame.d as Omit<PresenceUpdatePayload, 'activity'> &
          Partial<Pick<PresenceUpdatePayload, 'activity'>>;
        // `guildIds` is the path it came by (docs/03, who sees your status).
        store.onPresence(
          presence.userId,
          presence.status,
          presence.activity,
          presence.guildIds,
          presence.customStatus,
        );
        // Connected and not loaded in a server whose list is open: requested by id (0.0.32).
        if (presence.status !== 'offline') this.noteUnloaded(presence.userId, presence.guildIds);
        return;
      }

      case GatewayEvent.USER_SETTINGS_UPDATE:
        store.onSettings(frame.d as UserSettingsUpdatePayload);
        return;

      case GatewayEvent.USER_GUILD_PRIVACY_UPDATE: {
        const privacy = frame.d as UserGuildPrivacyUpdatePayload;
        store.onGuildPrivacy(privacy.guildId, privacy.allowDms);
        return;
      }

      case GatewayEvent.MESSAGE_ACK:
        // Read in another session of yours (or this one's echo, which changes nothing): out with
        // the dot and the mentions (and with them the title's and the badge's number).
        // With `manual`, it was marked unread instead (docs/03): the pointer goes back, the
        // counter comes recomputed and the open conversation holds it; nothing has been read.
        store.onReadAck([frame.d as MessageAckPayload]);
        return;

      case GatewayEvent.MESSAGE_ACK_BULK:
        // The same with several channels ("Mark as read" a server): a single change.
        store.onReadAck((frame.d as MessageAckBulkPayload).readStates);
        return;

      case GatewayEvent.RELATIONSHIP_ADD:
      case GatewayEvent.RELATIONSHIP_UPDATE: {
        const relationship = frame.d as Relationship;
        // A new request (not the same one again): the app may notify it.
        const alreadyHadIt = store.relationships.some(
          (r) => r.user.id === relationship.user.id && r.type === relationship.type,
        );
        store.onRelationshipAdd(relationship);
        if (!alreadyHadIt) this.effects.onNewRelationship?.(relationship);
        return;
      }

      case GatewayEvent.RELATIONSHIP_REMOVE:
        store.onRelationshipRemove((frame.d as { userId: string }).userId);
        return;

      case GatewayEvent.TYPING_START: {
        const typing = frame.d as { channelId: string; userId: string };
        store.onTyping(typing.channelId, typing.userId);
        return;
      }

      case GatewayEvent.MESSAGE_CREATE: {
        const message = frame.d as Message;
        // A poll's end notice is on its creator's behalf, but they didn't write it (the sweep
        // may end it while they're elsewhere): it doesn't count as read for them (docs/02, polls).
        const mine = message.author?.id === store.user?.id && message.type !== 'poll_result';
        const server = store.servers.find((s) => s.id === message.guildId);
        // Their message is already here: "is typing" can't stay on top of it.
        if (message.author) store.stopTyping(message.channelId, message.author.id);

        // A message in a thread (docs/03, threads): it reaches whoever sees its channel. A
        // server's message whose channel isn't in its list is a thread's.
        if (server && !server.channels.some((channel) => channel.id === message.channelId)) {
          this.onThreadMessage(message, server, mine);
          return;
        }

        // In a muted server or channel, an @everyone doesn't count (docs/03, muting).
        const mentioned =
          !mine &&
          mentionsMe(
            message,
            store.user?.id,
            server?.me.roleIds ?? [],
            server !== undefined && isMuted(store, server.id, message.channelId),
          );
        // A DM in your message requests (R2) waits in Requests: no counter, no sound and no
        // notification. Replying takes it out before your message arrives (its CHANNEL_UPDATE).
        const request =
          !server && inRequests(conversationById(store.privateChannels, message.channelId));
        if (server) {
          store.onServerMessage(message, mine, mentioned);
        } else {
          store.onMessage(
            message.channelId,
            message.id,
            mine,
            !request && (message.type === 'default' || message.type === 'reply'),
          );
        }
        if (this.queryClient) receiveMessage(this.queryClient, message);
        // The message sound and, with the window behind, the system notification (if you want
        // them), once it's painted.
        if (!request) this.effects.onNotifiableMessage?.(message, server, mine);
        return;
      }

      case GatewayEvent.GUILD_CREATE:
        store.onGuildCreate(frame.d as Server);
        return;

      case GatewayEvent.GUILD_UPDATE:
        store.onGuildUpdate(frame.d as ServerMeta);
        return;

      case GatewayEvent.GUILD_TIER_UPDATE: {
        const tier = frame.d as GuildTierUpdatePayload;
        store.onGuildTier(tier.guildId, tier.tier, tier.tierExpiresAt, tier.overture ?? null);
        return;
      }

      case GatewayEvent.GUILD_EMOJIS_UPDATE: {
        const { guildId, emojis } = frame.d as GuildEmojisUpdatePayload;
        store.onGuildEmojis(guildId, emojis);
        return;
      }

      case GatewayEvent.GUILD_STICKERS_UPDATE: {
        const { guildId, stickers } = frame.d as GuildStickersUpdatePayload;
        store.onGuildStickers(guildId, stickers);
        return;
      }

      case GatewayEvent.GUILD_DELETE: {
        const { id } = frame.d as { id: string };
        store.onGuildDelete(id);
        // Its list goes with it: if you come back, it's requested again from the start.
        this.membersRequested.delete(id);
        this.lookups.forget(id);
        return;
      }

      case GatewayEvent.GUILD_MEMBER_ADD:
        store.onMemberUpsert(frame.d as GuildMember, true);
        return;

      case GatewayEvent.GUILD_MEMBER_UPDATE: {
        const member = frame.d as GuildMember;
        store.onMemberUpsert(member, false);
        // If it's my member record, my roles change now (a roles panel in another tab, or a
        // role I'm given): the rebuilt view arrives behind with the same.
        // And my nickname (docs/02, nicknames), which whoever moderates may have changed.
        if (member.user.id === store.user?.id) {
          store.onOwnRoles(member.guildId, member.roleIds);
          store.onOwnNickname(member.guildId, member.nickname);
          // And my profile there (P3), changed in another tab.
          store.onOwnGuildProfile(member.guildId, member);
        }
        return;
      }

      case GatewayEvent.GUILD_MEMBER_REMOVE: {
        const removed = frame.d as { guildId: string; userId: string };
        store.onMemberRemove(removed.guildId, removed.userId);
        return;
      }

      case GatewayEvent.VOICE_STATE_UPDATE: {
        const event = frame.d as VoiceStateEvent;
        // The previous state, for whoever needs to know what changed (the "someone joins" or
        // "someone leaves" sounds of my channel).
        const previous = store.voiceStates[event.guildId]?.[event.userId];
        store.onVoiceState(event);
        for (const listener of this.voiceListeners) listener(event, previous);
        return;
      }

      case GatewayEvent.SCREEN_SHARE_QUALITY_WARNING:
        for (const listener of this.screenListeners) {
          listener({
            kind: 'warning',
            source: 'screen',
            data: frame.d as ScreenShareQualityWarningPayload,
          });
        }
        return;

      case GatewayEvent.SCREEN_SHARE_REVOKED:
        for (const listener of this.screenListeners) {
          listener({
            kind: 'revoked',
            source: 'screen',
            data: frame.d as ScreenShareRevokedPayload,
          });
        }
        return;

      case GatewayEvent.CAMERA_QUALITY_WARNING:
        for (const listener of this.screenListeners) {
          listener({
            kind: 'warning',
            source: 'camera',
            data: frame.d as CameraQualityWarningPayload,
          });
        }
        return;

      case GatewayEvent.CAMERA_REVOKED:
        for (const listener of this.screenListeners) {
          listener({ kind: 'revoked', source: 'camera', data: frame.d as CameraRevokedPayload });
        }
        return;

      case GatewayEvent.VOICE_CHANNEL_STATUS_UPDATE: {
        const { guildId, channelId, status } = frame.d as VoiceChannelStatusUpdatePayload;
        store.onVoiceChannelStatus(guildId, channelId, status);
        return;
      }

      // Who handles a ticket (docs/03, tickets): only its row in the list.
      case GatewayEvent.CHANNEL_TICKET_UPDATE: {
        const { channelId, ticket } = frame.d as ChannelTicketUpdatePayload;
        store.onChannelTicket(channelId, ticket);
        return;
      }

      case GatewayEvent.CALL_CREATE:
      case GatewayEvent.CALL_UPDATE:
        store.onCall(frame.d as CallPayload);
        return;

      case GatewayEvent.CALL_DELETE: {
        const end = frame.d as CallDeletePayload;
        store.onCallDelete(end.channelId);
        // The call's message starts saying how long it lasted, without requesting it again.
        if (this.queryClient) closeCallMessage(this.queryClient, end);
        return;
      }

      case GatewayEvent.GUILD_MEMBERS_CHUNK: {
        const page = frame.d as GuildMembersChunkPayload;
        store.onMembersChunk(page);
        // The answer to `online` without its mark: a gateway from before 0.0.32, which took it
        // for the first page (and the store, rightly, as a page). No more requests by id to it.
        if (page.nonce !== null && this.onlineNonces.delete(page.nonce) && page.online !== true) {
          this.membersLegacy = true;
          this.lookups.clear();
        }

        const waiting = page.nonce === null ? undefined : this.searches.get(page.nonce);
        if (waiting && page.nonce !== null) {
          this.searches.delete(page.nonce);
          waiting(page.members);
        }
        return;
      }

      case GatewayEvent.MESSAGE_UPDATE:
        if (this.queryClient) updateMessage(this.queryClient, frame.d as Message);
        return;

      case GatewayEvent.MESSAGE_DELETE: {
        const deleted = frame.d as { id: string; channelId: string; purged?: boolean };
        // In a thread, one reply less (a removed tombstone was already counted out).
        if (deleted.purged !== true && deleted.channelId in store.threads) {
          store.onThreadMessageDeleted(deleted.channelId, deleted.id);
        }
        if (this.queryClient) {
          if (deleted.purged === true) {
            dropMessage(this.queryClient, deleted.channelId, deleted.id);
          } else {
            markDeleted(this.queryClient, deleted.channelId, deleted.id);
          }
        }
        return;
      }

      case GatewayEvent.MESSAGE_DELETE_BULK: {
        // The staff deleting all of an account's messages: a tombstone each, in one go.
        const bulk = frame.d as MessageDeleteBulkPayload;
        if (this.queryClient) {
          for (const id of bulk.ids) markDeleted(this.queryClient, bulk.channelId, id);
        }
        return;
      }

      case GatewayEvent.MESSAGE_REACTION_ADD:
      case GatewayEvent.MESSAGE_REACTION_REMOVE: {
        const reaction = frame.d as {
          channelId: string;
          messageId: string;
          guildId: string;
          userId: string;
          emoji: string;
        };
        if (this.queryClient) {
          const added = frame.t === GatewayEvent.MESSAGE_REACTION_ADD;
          const mine = reaction.userId === store.user?.id;
          // The echo of yours while the API still hasn't answered all of them: the chip is
          // already as it will end up (messages.ts, `toggleReactionOptions`).
          if (!(mine && isReactionInFlight(reaction.messageId, reaction.emoji))) {
            applyReaction(this.queryClient, { ...reaction, added: added, mine: mine });
          }
          // The list of who has reacted, if it's loaded (the tooltip, "View reactions").
          applyReactor(this.queryClient, {
            ...reaction,
            added: added,
            user: added ? knownReactor(store, reaction, reaction.userId) : null,
          });
        }
        return;
      }

      // Whoever manages the messages removed all of one emoji, or all of them (docs/03): out
      // with the chip (or all of them) and the list of who, also if they were yours.
      case GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI:
      case GatewayEvent.MESSAGE_REACTION_REMOVE_ALL: {
        const removed = frame.d as MessageReactionRemoveAllPayload;
        if (this.queryClient) {
          const emoji =
            frame.t === GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI
              ? (frame.d as MessageReactionRemoveEmojiPayload).emoji
              : null;
          removeMessageReactions(this.queryClient, { ...removed, emoji });
          clearReactors(this.queryClient, { ...removed, emoji });
        }
        return;
      }

      // Threads (docs/03, threads): what's known of them, and the message they were born from.
      case GatewayEvent.THREAD_CREATE:
      case GatewayEvent.THREAD_UPDATE:
        store.rememberThreads([frame.d as Thread]);
        return;

      case GatewayEvent.THREAD_DELETE: {
        const deleted = frame.d as ThreadDeletePayload;
        store.onThreadDelete(deleted.id);
        if (this.queryClient) detachThread(this.queryClient, deleted);
        return;
      }

      case GatewayEvent.THREAD_MEMBER_UPDATE:
        store.onThreadFollow(frame.d as ThreadMemberUpdatePayload);
        return;

      default:
        return;
    }
  }

  /**
   * A message in a thread (docs/03, threads). Its number goes up wherever it shows; whoever
   * follows the thread (or is mentioned in it) gets its unreads, sound and notification as in a
   * channel, with the channel's mute. The others, nothing else: a busy thread doesn't call
   * the whole channel.
   */
  private onThreadMessage(message: Message, server: Server, mine: boolean): void {
    const store = useGatewayStore.getState();
    const parentId = store.threads[message.channelId]?.parentId ?? null;
    const muted = isMuted(store, server.id, parentId ?? message.channelId);
    const mentioned = !mine && mentionsMe(message, store.user?.id, server.me.roleIds, muted);
    store.onThreadMessage(message, mine, mentioned);
    if (this.queryClient) {
      receiveMessage(this.queryClient, message);
      // The “N replies” of a thread not yet known (only its message's summary is loaded).
      if (parentId === null) bumpUnknownThread(this.queryClient, message);
    }
    if (message.channelId in store.followedThreads || mentioned) {
      this.effects.onNotifiableMessage?.(message, server, mine);
    }
  }

  /**
   * Beats with jitter on the first heartbeat.
   *
   * Without jitter, after a gateway restart all the clients beat in the same millisecond and
   * pile up a workload spike on it right when it's starting.
   */
  private startHeartbeat(intervalMs: number): void {
    this.clearTimers();

    this.firstBeat = setTimeout(() => {
      this.firstBeat = null;
      this.beat();
      this.heartbeatTimer = setInterval(() => {
        this.beat();
      }, intervalMs);
    }, intervalMs * Math.random());
  }

  /**
   * A heartbeat, with its deadline: if the ack doesn't arrive within `ACK_TIMEOUT_MS`, the
   * connection is dead and it's let go. With a deadline pending it doesn't beat again: it's the
   * same heartbeat.
   */
  private beat(): void {
    if (this.socket?.readyState !== SOCKET_OPEN || this.ackDeadline !== null) return;

    // The deadline, before sending: the ack may arrive before returning from here.
    this.ackDeadline = setTimeout(() => {
      this.ackDeadline = null;
      this.abandon('no heartbeat ack');
    }, ACK_TIMEOUT_MS);
    this.send({ op: Opcode.HEARTBEAT });
  }

  private onClose(code: number): void {
    this.clearTimers();
    this.socket = null;
    this.ready = false;
    // A connection that held starts the wait again from the bottom; one that dropped right
    // after connecting doesn't (`STABLE_MS`). Nor does whoever leaves for exceeding frames.
    const held = this.readySince !== null && Date.now() - this.readySince >= STABLE_MS;
    if (held && code !== CloseCode.RATE_LIMITED) this.attempt = 0;
    this.readySince = null;

    if (this.stopped) return;

    if (code === CloseCode.ACCOUNT_SANCTIONED) {
      requireClientConfig().onAccountSanctioned();
      useGatewayStore.getState().setStatus('disconnected');
      return;
    }

    // The account was deleted or has its deletion requested (phase 9): its sessions no longer
    // exist. Neither reconnect nor resume; back to the entrance.
    if (code === CloseCode.ACCOUNT_DELETED) {
      useGatewayStore.getState().setStatus('disconnected');
      requireClientConfig().onAccountClosed();
      return;
    }

    // The password was changed on another device closing the other sessions: this one is no
    // longer valid. To the entrance, as when deleting the account.
    if (code === CloseCode.SESSION_REVOKED) {
      useGatewayStore.getState().setStatus('disconnected');
      requireClientConfig().onSessionRevoked();
      return;
    }

    if (!shouldReconnect(code)) {
      // The problem is the identity: retrying doesn't fix it, signing in again is needed.
      useGatewayStore.getState().setStatus('disconnected');
      return;
    }

    if (!canResumeAfter(code)) {
      this.sessionId = null;
      this.seq = 0;
    }

    // The session expired: it's not the network, it has to identify from scratch. It's done
    // now, without the wait the resume attempt left.
    if (code === CloseCode.SESSION_EXPIRED) this.attempt = 0;

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

    // Without network, each attempt would fail and lengthen the next wait: it waits for it to
    // come back (`onNetworkChange` opens at once). The minute is in case the platform is wrong.
    const offline = requireClientConfig().platform.isOnline() === false;
    const delay = offline ? BACKOFF_MAX_MS : backoffDelay(this.attempt);
    if (!offline) this.attempt++;

    useGatewayStore.getState().setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.open();
    }, delay);
  }

  private send(frame: unknown): void {
    if (this.socket?.readyState === SOCKET_OPEN) this.socket.send(JSON.stringify(frame));
  }
}

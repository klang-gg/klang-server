/**
 * The bot gateway: connections, sessions, the fanout and the view diff (Klang 0.0.25; docs/03,
 * "El gateway de bots"; docs/12, 12.3).
 *
 * It speaks Discord's protocol (opcodes, close codes, event names and `snake_case` payloads with
 * compatible ids) on top of what the people's gateway already does, shared in
 * `@klang/gateway-core`: each member's view of a server, the permissions cache, the
 * subscription to `guild:{id}` and `user:{id}` and the resume buffer. The same hard rules:
 *
 * 1. **translate and serialize once per event**, not per bot: a `MESSAGE_CREATE` is converted
 *    once, and has at most a variant without content (`MESSAGE_CONTENT`);
 * 2. **no Postgres in the fanout**: the views, the members and the threads are loaded on
 *    `IDENTIFY` and `RESUME`, on `GUILD_CREATE` and when a view is rebuilt after an
 *    invalidation; events are then translated with what's in memory;
 * 3. **cut off the socket that can't keep up** before it degrades the rest.
 *
 * A **session** (Discord's `session_id`) outlives its **connection**: if the socket drops
 * without a final close code, the session keeps listening and filling its buffer for the resume
 * window, so a bot that reconnects with `RESUME` gets what happened meanwhile, as in Discord.
 */
import { randomUUID } from 'node:crypto';

import {
  ApiCloseCode,
  ApiGatewayOp,
  ApiIntent,
  toApiAutoModExecution,
  compatId,
  filterMessageContent,
  guildCreateMembers,
  guildIdContext,
  gatewayQuerySchema,
  heartbeatAckFrame,
  heartbeatDataSchema,
  heartbeatRequestFrame,
  helloFrame,
  identifyDataSchema,
  identifyProblem,
  intentsProblem,
  incomingFrameSchema,
  invalidSessionFrame,
  isPrivateChannelType,
  isReconnectableClose,
  isResumeWithoutSession,
  presenceDataSchema,
  readsContent,
  readyData,
  receivesEvent,
  reconnectFrame,
  resumeDataSchema,
  supportsGatewayVersion,
  toApiGuildCreate,
  toApiMember,
  toApiReadyApplication,
  toApiAuditLogEntry,
  toApiAuditLogEntryEvent,
  toApiThread,
  toApiThreadListSyncEvent,
  toApiThreadMember,
  toApiThreadMembersUpdateEvent,
  toApiUnavailableGuild,
  toApiUser,
  HEARTBEAT_INTERVAL_MS,
  type ApiMessageEvent,
  type GuildIdContext,
  type IdentifyData,
  type MemberSource,
  type UserSource,
} from '@klang/bot-api';
import { serverIdsOf, type ServerData } from '@klang/db';
import {
  NO_STOPWATCH,
  createPermissionCache,
  createResumeBuffer,
  createSerialQueue,
  createStopwatch,
  createSubscriptionRegistry,
  createTimeoutWatcher,
  dispatchFrame,
  eventScopeOf,
  guildIdsOf,
  memberViewsOf,
  parsePublishedEvent,
  scheduleTimingSummaries,
  serializePayload,
  serverViewsOf,
  userChannel,
  type Laps,
  type PublishedEvent,
  type Stopwatch,
} from '@klang/gateway-core';
import {
  GatewayEvent,
  RESUME_BUFFER_TTL_SECONDS,
  type AuditLogEntryPayload,
  type AutomodExecutionPayload,
  type ThreadMembersPayload,
} from '@klang/protocol';
import {
  consumeLocal,
  fullLocalBucket,
  interactionsChannel,
  ipBucketKey,
  type AutomodRule,
  type LocalBucket,
  type PresenceStatus,
  type PublicUser,
  type Server,
} from '@klang/shared';
import { BOT_TOKEN_REVOKED_CHANNEL, realIp } from '@klang/shared/server-only';
import type {
  HttpRequest,
  HttpResponse,
  WebSocket,
  WebSocketBehavior,
  us_socket_context_t,
} from 'uWebSockets.js';

import { applicationIdOfToken, authenticateBot, type AuthenticatedBot } from './auth.js';
import {
  ZSTD_AVAILABLE,
  createStreamEncoder,
  type StreamEncoder,
  type TransportCompression,
} from './compression.js';
import { db } from './db.js';
import { env } from './env.js';
import { activeThreadsOf, loadMembers, threadFollowsOf, userSourceOf } from './guild-data.js';
import {
  FRAMES,
  admitSession,
  authBlockedFor,
  countAuthFailure,
  forgetSession,
  newestSession,
  spendIdentify,
  spendResume,
  touchSession,
} from './limits.js';
import { logger } from './logger.js';
import * as metrics from './metrics.js';
import {
  addPresence,
  announcePresence,
  presenceStatusOf,
  refreshPresence,
  removePresence,
} from './presence.js';
import { captureError } from './sentry.js';
import { diffSnapshots, guildSourceOf, snapshotOf, type GuildSnapshot } from './snapshots.js';
import {
  RecentMessages,
  isTranslatedList,
  translateAutomodRuleEvent,
  translateGuildEvent,
  type GuildMemory,
  type Translated,
} from './translate.js';
import { subscriber, valkey } from './valkey.js';

// --- Configuration --------------------------------------------------------------------------

/** If a socket piles up more than this unsent, it's closed: a slow bot doesn't degrade the rest. */
const MAX_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
/** What a bot can send in one frame (Discord's limit is 4096 bytes; a margin). */
const MAX_INCOMING_BYTES = 16 * 1024;
/** Margin over the interval before asking for a heartbeat (op 1), and then before closing. */
const HEARTBEAT_GRACE_MS = 10_000;
/** Without `IDENTIFY` or `RESUME` in this long, out with `4003`. */
const IDENTIFY_TIMEOUT_MS = 30_000;
/** How long a session whose socket dropped keeps listening, waiting for its `RESUME`. */
const RESUME_WINDOW_MS = RESUME_BUFFER_TTL_SECONDS * 1000;
/**
 * The resume buffer (docs/03, the bot gateway, limits): the last 2000 dispatches, each up to
 * 64 KB (a bigger one, as a `READY` or a large `GUILD_CREATE`, keeps only its `s`), for 3 min.
 */
const RESUME_BUFFER_FRAMES = 2_000;
/**
 * And at most 5 MB per session in Valkey (U20, decided on 16 November 2026): each event is
 * copied into the buffer of every session that gets it, so a server with 25 bots copies each
 * message 50 times, and 2000 frames of up to 64 KB were up to 128 MB a session. Past it the
 * oldest frames go, and a `RESUME` from before them is `INVALID_SESSION` (false): the bot
 * identifies again (docs/03, the bot gateway, limits).
 */
const RESUME_BUFFER_BYTES = 5 * 1024 * 1024;
/**
 * Presence changes (op 3) per session (not per connection: a new connection that resumes doesn't
 * get a full bucket again): each one goes to all the bot's servers.
 */
const PRESENCE_BUCKET = { name: 'bot-presence', capacity: 5, windowSeconds: 20 };
/** Views pending a rebuild are gathered this long (changes come in bursts). */
const VIEWS_DEBOUNCE_MS = 100;
/** The internal notice between bot gateways on `user:{botId}`: close these sessions. */
const SESSIONS_CLOSED_EVENT = 'BOT_SESSIONS_CLOSED';

export interface BotGatewayOptions {
  /** `resume_gateway_url` in the `READY`. */
  readonly publicUrl: string;
}

// --- State ----------------------------------------------------------------------------------

interface SocketData {
  readonly connectionId: string;
  /** Its real IP's bucket key (an IPv6 by its /64): failed token checks count against it. */
  readonly ip: string;
  /** A close code if the URL was wrong (`v`, `encoding`, `compress`). */
  readonly refused: number | null;
  readonly compression: TransportCompression | null;
}

interface Connection {
  readonly id: string;
  /** `SocketData.ip`. */
  readonly ip: string;
  socket: WebSocket<SocketData> | null;
  readonly encoder: StreamEncoder | null;
  /** Writes in order (the compression is asynchronous). */
  outbox: Promise<void>;
  readonly frames: LocalBucket;
  lastHeartbeat: number;
  heartbeatRequested: boolean;
  /** Since when it waits for `IDENTIFY` or `RESUME` (reset after an `INVALID_SESSION`). */
  waitingSince: number;
  /** An `IDENTIFY` or `RESUME` is on its way. */
  handshaking: boolean;
  /** The application of the token on its way, for a revocation that arrives meanwhile. */
  applicationId: bigint | null;
  session: Session | null;
  /** A close is on its way (it goes out after what's queued). */
  closing: boolean;
  closed: boolean;
}

interface Session {
  readonly id: string;
  readonly applicationId: bigint;
  readonly intents: number;
  readonly largeThreshold: number;
  user: UserSource;
  status: PresenceStatus;
  /** Its presence changes (op 3): `PRESENCE_BUCKET`. */
  readonly presence: LocalBucket;
  seq: number;
  connection: Connection | null;
  /**
   * Dispatches that arrived while the `READY` (or the `RESUMED`, or a `GUILD_CREATE`) was being
   * prepared: they go out in order right behind. Null: it dispatches directly.
   */
  pending: { t: string; payload: string }[] | null;
  /** Its servers, as it last saw them (the base of the diff). */
  readonly guilds: Map<string, GuildSnapshot>;
  /** Its DMs (their guild ids). */
  readonly dms: Set<string>;
  /** Servers whose view changed while it was preparing: rebuilt once it's ready. */
  readonly dirty: Set<string>;
  detachTimer: NodeJS.Timeout | null;
  /** The last write to its buffer in Valkey: a local resume waits for it before reading. */
  lastMirror: Promise<unknown>;
  closed: boolean;
}

/** One server in memory, shared by every bot session in it. */
interface GuildCache extends GuildMemory {
  data: ServerData;
  context: GuildIdContext;
}

// --- The gateway ----------------------------------------------------------------------------

export function createBotGateway(options: BotGatewayOptions) {
  const instanceId = randomUUID();
  const connections = new Map<string, Connection>();
  const sessions = new Map<string, Session>();
  const guildCaches = new Map<string, GuildCache>();
  const loadingGuilds = new Map<string, Promise<GuildCache>>();
  const recent = new RecentMessages();
  const queue = createSerialQueue();
  const timeouts = createTimeoutWatcher();
  const permissions = createPermissionCache({ db, logger });
  const buffer = createResumeBuffer({
    valkey,
    keyPrefix: 'bot-session:',
    size: RESUME_BUFFER_FRAMES,
    maxBufferBytes: RESUME_BUFFER_BYTES,
  });
  const subscriptions = createSubscriptionRegistry({
    subscriber,
    onUnsubscribeError: logFailure('unsubscribe'),
  });

  function logFailure(what: string): (error: unknown) => void {
    return (error: unknown) => {
      logger.error({ err: error }, `failed to ${what}`);
      captureError(error, what);
    };
  }

  // --- Writing ------------------------------------------------------------------------------

  function writeRaw(connection: Connection, data: string | Buffer, binary: boolean): void {
    const socket = connection.socket;
    if (socket === null || connection.closed) return;
    if (socket.getBufferedAmount() > MAX_BACKPRESSURE_BYTES) {
      metrics.eventDropped();
      logger.warn({ connectionId: connection.id }, 'socket saturated, closing it');
      closeConnection(connection, ApiCloseCode.UNKNOWN_ERROR);
      return;
    }
    socket.send(data, binary, false);
  }

  /** Writes a frame, compressed with the connection's context if it asked for it. In order. */
  function write(connection: Connection | null, text: string): void {
    if (connection === null || connection.closed) return;
    const encoder = connection.encoder;
    if (encoder === null) {
      writeRaw(connection, text, false);
      return;
    }
    connection.outbox = connection.outbox
      .then(() => encoder.encode(text))
      .then((compressed) => {
        writeRaw(connection, compressed, true);
      })
      .catch((error: unknown) => {
        if (connection.closed) return;
        logger.error({ err: error, connectionId: connection.id }, 'failed to compress a frame');
        closeConnection(connection, ApiCloseCode.UNKNOWN_ERROR);
      });
  }

  function send(connection: Connection | null, frame: unknown): void {
    write(connection, JSON.stringify(frame));
  }

  /**
   * Closes after whatever is already queued has gone out, and on the next tick: closing right
   * after writing discards what was written, and a bot needs the code to know what to do.
   */
  function closeConnection(connection: Connection, code: number): void {
    if (connection.closed || connection.closing) return;
    connection.closing = true;
    metrics.closedWith(code);
    const session = connection.session;
    // A final code ends the session too: no resume, no listening any more.
    if (!isReconnectableClose(code) && session !== null) {
      connection.session = null;
      session.connection = null;
      teardownSession(session, { dropBuffer: true });
    }
    void connection.outbox.then(() => {
      setImmediate(() => {
        if (!connection.closed) connection.socket?.end(code);
      });
    });
  }

  /** Numbers a dispatch and writes it (to the socket, if it has one). Returns the frame. */
  function numberAndWrite(session: Session, t: string, payload: string): string {
    session.seq++;
    const frame = dispatchFrame(t, payload, session.seq);
    write(session.connection, frame);
    metrics.eventDispatched(session.applicationId.toString());
    return frame;
  }

  /** Numbers a dispatch and writes it, or queues it behind what's being prepared. */
  function dispatch(session: Session, t: string, payload: string): string | null {
    if (session.closed) return null;
    if (session.pending !== null) {
      session.pending.push({ t, payload });
      return null;
    }
    return numberAndWrite(session, t, payload);
  }

  async function mirrorOne(session: Session, frame: string, replayable: boolean): Promise<void> {
    const mirrored = buffer.bufferFrame(session.id, frame, replayable);
    session.lastMirror = mirrored.catch(() => undefined);
    await mirrored;
  }

  /** One dispatch outside the fanout (an install), mirrored in the resume buffer. */
  async function dispatchOne(session: Session, t: string, payload: string): Promise<void> {
    const frame = dispatch(session, t, payload);
    if (frame !== null) await mirrorOne(session, frame, true);
  }

  /**
   * What the handshake itself sends (`READY`, its `GUILD_CREATE`s, `RESUMED`): right away, ahead
   * of whatever the fanout queued meanwhile in `pending`.
   */
  async function dispatchNow(
    session: Session,
    t: string,
    payload: string,
    replayable = true,
    watch: Laps = NO_STOPWATCH,
  ): Promise<void> {
    if (session.closed) return;
    const frame = numberAndWrite(session, t, payload);
    // Written (or handed to its compressor): where a handshake's timing stops (docs/01). The
    // `READY` leaves its own split, `ready`; the `GUILD_CREATE`s go on after it.
    watch.lap('write');
    if (t === 'READY') watch.split('ready');
    await mirrorOne(session, frame, replayable);
  }

  /** Many dispatches written at once and mirrored in one pipeline at the end. */
  class Batch {
    private readonly mirror: [string, string][] = [];
    private readonly touched: Session[] = [];

    send(session: Session, t: string, payload: string): void {
      const frame = dispatch(session, t, payload);
      if (frame === null) return;
      this.mirror.push([session.id, frame]);
      this.touched.push(session);
    }

    finish(): Promise<void> {
      const mirrored = buffer.bufferFrames(this.mirror);
      const settled = mirrored.catch(() => undefined);
      for (const session of this.touched) session.lastMirror = settled;
      return mirrored;
    }
  }

  /** Releases, in order, what was queued while the session was preparing. */
  async function flushPending(session: Session): Promise<void> {
    const pending = session.pending;
    if (pending === null) return;
    session.pending = null;
    const batch = new Batch();
    for (const queued of pending) batch.send(session, queued.t, queued.payload);
    await batch.finish();
  }

  // --- Guilds in memory ---------------------------------------------------------------------

  function memoryOf(data: ServerData): Pick<GuildCache, 'channelType' | 'rateLimitOf' | 'context'> {
    const context = guildIdContext({
      id: data.guild.id.toString(),
      roles: data.roles.map((role) => ({ id: role.id.toString(), isEveryone: role.isEveryone })),
    });
    return {
      context,
      channelType: (channelId) => {
        const row = data.channels.find((channel) => channel.id.toString() === channelId);
        return row === undefined || row.type === 'thread' ? undefined : row.type;
      },
      rateLimitOf: (channelId) =>
        data.channels.find((channel) => channel.id.toString() === channelId)?.rateLimitPerUser ?? 0,
    };
  }

  function updateGuildData(cache: GuildCache, data: ServerData): void {
    const memory = memoryOf(data);
    cache.data = data;
    cache.context = memory.context;
    (cache as { channelType: GuildCache['channelType'] }).channelType = memory.channelType;
    (cache as { rateLimitOf: GuildCache['rateLimitOf'] }).rateLimitOf = memory.rateLimitOf;
  }

  /** The server in memory, loading its members the first time (outside the fanout). */
  async function guildCacheFor(guildId: string, data: ServerData): Promise<GuildCache> {
    const existing = guildCaches.get(guildId);
    if (existing !== undefined) {
      updateGuildData(existing, data);
      return existing;
    }
    const loading = loadingGuilds.get(guildId);
    if (loading !== undefined) return loading;
    const load = loadMembers(BigInt(guildId))
      .then((members) => {
        const cache: GuildCache = { ...memoryOf(data), data, members };
        guildCaches.set(guildId, cache);
        return cache;
      })
      .finally(() => loadingGuilds.delete(guildId));
    loadingGuilds.set(guildId, load);
    return load;
  }

  /** A session stops listening to a guild; with nobody left in it here, its memory goes too. */
  function releaseGuild(session: Session, guildId: string): void {
    session.guilds.delete(guildId);
    session.dms.delete(guildId);
    subscriptions.releaseGuild(session.id, guildId);
    if (!subscriptions.hasGuild(guildId)) guildCaches.delete(guildId);
  }

  function releaseAll(session: Session): void {
    for (const guildId of [...session.guilds.keys(), ...session.dms])
      releaseGuild(session, guildId);
    subscriptions.releaseAllGuilds(session.id);
  }

  // --- GUILD_CREATE -------------------------------------------------------------------------

  function selfMember(session: Session, view: Server, cache: GuildCache): MemberSource {
    return (
      cache.members.get(session.applicationId.toString()) ?? {
        user: session.user,
        roleIds: view.me.roleIds,
        nickname: view.me.nickname,
        joinedAt: view.me.joinedAt,
        communicationDisabledUntil: view.me.communicationDisabledUntil ?? null,
      }
    );
  }

  /**
   * A server as the bot gets it after its `READY` or when installed: the guild, the channels it
   * sees, their active threads, the members its intents allow, and the empty lists Klang doesn't
   * have. Leaves the snapshot the diff starts from.
   */
  async function guildCreateFor(session: Session, view: Server, data: ServerData): Promise<string> {
    const cache = await guildCacheFor(view.id, data);
    const snapshot = snapshotOf(view, data);
    const textIds = view.channels.filter((channel) => channel.type === 'text').map((c) => c.id);
    const threads = (await activeThreadsOf(textIds)).map((thread) =>
      toApiThread(thread, { rateLimitPerUser: cache.rateLimitOf(thread.parentId) }),
    );
    const { members, large } = guildCreateMembers(
      session.intents,
      view.memberCount,
      session.largeThreshold,
    );
    const included =
      members === 'all' && cache.members.size >= view.memberCount
        ? [...cache.members.values()]
        : [selfMember(session, view, cache)];
    session.guilds.set(view.id, snapshot);
    return serializePayload(
      toApiGuildCreate(guildSourceOf(view, data), {
        joinedAt: view.me.joinedAt,
        channels: [...snapshot.channels.values()].map((entry) => entry.data),
        threads,
        members: included.map((member) => toApiMember(cache.context, member)),
        large,
      }),
    );
  }

  /** Loads a session's servers and DMs (`IDENTIFY` and a resume from another instance). */
  async function loadGuilds(session: Session): Promise<{
    servers: Server[];
    data: ReadonlyMap<string, ServerData>;
    dmIds: string[];
  }> {
    const botId = session.applicationId;
    const [{ servers, data }, all, serverIds] = await Promise.all([
      serverViewsOf(db, botId, timeouts),
      guildIdsOf(db, botId),
      serverIdsOf(db, botId),
    ]);
    const isServer = new Set(serverIds.map((id) => id.toString()));
    const dmIds = all.map((id) => id.toString()).filter((id) => !isServer.has(id));
    return { servers, data, dmIds };
  }

  // --- Sessions -----------------------------------------------------------------------------

  function newSession(
    id: string,
    bot: AuthenticatedBot,
    meta: { intents: number; largeThreshold: number; status: PresenceStatus },
  ): Session {
    return {
      id,
      applicationId: bot.applicationId,
      intents: meta.intents,
      largeThreshold: meta.largeThreshold,
      user: userSourceOf(bot.user),
      status: meta.status,
      presence: fullLocalBucket(PRESENCE_BUCKET, Date.now()),
      seq: 0,
      connection: null,
      pending: [],
      guilds: new Map(),
      dms: new Set(),
      dirty: new Set(),
      detachTimer: null,
      lastMirror: Promise.resolve(),
      closed: false,
    };
  }

  function metaKey(sessionId: string): string {
    return `bot-session:${sessionId}:meta`;
  }

  async function rememberSession(session: Session): Promise<void> {
    await Promise.all([
      buffer.rememberOwner(session.id, session.applicationId),
      valkey.set(
        metaKey(session.id),
        JSON.stringify({
          intents: session.intents,
          largeThreshold: session.largeThreshold,
          status: session.status,
        }),
        'EX',
        RESUME_BUFFER_TTL_SECONDS,
      ),
    ]);
  }

  /**
   * The session's servers and DMs, subscribed, with the guild memory loaded and each server's
   * snapshot (the diff's base). Subscribed **before** reading: what changes meanwhile waits in
   * `pending`, or is a rebuild marked `dirty`.
   */
  async function subscribeSession(
    session: Session,
    watch: Laps = NO_STOPWATCH,
  ): Promise<{ servers: Server[]; data: ReadonlyMap<string, ServerData> }> {
    // Both at once (Klang 0.0.27): two subscriptions on the same connection, one round trip.
    await Promise.all([
      subscriptions.addUser(session.applicationId, session.id),
      listenToInteractions(session.applicationId),
    ]);
    watch.lap('subscribe');
    const { servers, data, dmIds } = await loadGuilds(session);
    watch.lap('queries');
    if (session.closed) return { servers: [], data };
    await subscriptions.addGuilds(
      [...servers.map((server) => BigInt(server.id)), ...dmIds.map((id) => BigInt(id))],
      session.id,
    );
    watch.lap('subscribe');
    for (const id of dmIds) session.dms.add(id);
    // The members of every server at once (Klang 0.0.27): one after another, each server not yet
    // in memory was a round trip to Postgres in a row. `guildCacheFor` loads each one only once.
    await Promise.all(
      servers.map(async (server) => {
        const serverData = data.get(server.id);
        if (serverData === undefined) return;
        await guildCacheFor(server.id, serverData);
        session.guilds.set(server.id, snapshotOf(server, serverData));
      }),
    );
    watch.lap('members');
    return { servers, data };
  }

  /** Over the cap of sessions per application: the oldest go, wherever they are. */
  async function enforceSessionCap(session: Session): Promise<void> {
    const evicted = await admitSession(session.applicationId, session.id);
    if (evicted.length === 0) return;
    logger.info({ applicationId: session.applicationId.toString() }, 'too many bot sessions');
    await valkey.publish(
      userChannel(session.applicationId),
      JSON.stringify({
        event: SESSIONS_CLOSED_EVENT,
        data: { sessionIds: evicted, instanceId: null, code: ApiCloseCode.SESSION_TIMED_OUT },
      }),
    );
  }

  /**
   * Ends a session: its subscriptions, its presence (offline if it was the bot's last one) and its
   * place among the application's sessions. `dropBuffer`: it can't be resumed either (a revoked
   * token, a final close code).
   */
  function teardownSession(session: Session, how: { dropBuffer: boolean }): void {
    if (session.closed) return;
    session.closed = true;
    if (session.detachTimer !== null) clearTimeout(session.detachTimer);
    session.detachTimer = null;
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    const guildIds = [...session.guilds.keys(), ...session.dms];
    releaseAll(session);
    if (subscriptions.removeUser(session.applicationId, session.id)) {
      stopListeningToInteractions(session.applicationId);
    }
    const botId = session.applicationId;
    void removePresence(botId, session.id)
      .then(async (wasLast) => {
        await forgetSession(botId, session.id);
        if (wasLast) await announcePresence(botId, guildIds, 'offline');
        if (how.dropBuffer) {
          await Promise.all([
            buffer.dropBuffer(session.id),
            buffer.forgetOwner(session.id),
            valkey.del(metaKey(session.id)),
          ]);
        }
      })
      .catch(logFailure('clean up a bot session'));
  }

  /** The socket dropped without a final code: the session waits for its `RESUME` a while. */
  function detach(session: Session): void {
    session.connection = null;
    if (session.closed) return;
    session.detachTimer = setTimeout(() => {
      session.detachTimer = null;
      if (session.connection === null) teardownSession(session, { dropBuffer: false });
    }, RESUME_WINDOW_MS);
    session.detachTimer.unref();
  }

  /**
   * After the `READY` or the `RESUMED`: what changed meanwhile, its presence. After a `RESUME`,
   * the presence is announced only if what the others see changed (it had expired): the same
   * status again was an event to every member of every server of the bot, on each resume.
   */
  async function afterHandshake(session: Session, resumed = false): Promise<void> {
    for (const guildId of session.dirty) scheduleRebuild(guildId);
    session.dirty.clear();
    await enforceSessionCap(session);
    const changed = await addPresence(session.applicationId, session.id, session.status);
    if (resumed && !changed) return;
    await announcePresence(
      session.applicationId,
      [...session.guilds.keys(), ...session.dms],
      session.status,
    );
  }

  // --- IDENTIFY -----------------------------------------------------------------------------

  /**
   * Whether the session ended. A function so the type checker doesn't assume it can't have
   * changed during an `await`.
   */
  function isClosed(session: Session): boolean {
    return session.closed;
  }

  /** Whether a handshake has to stop: its socket closed or is closing. */
  function abandoned(connection: Connection): boolean {
    return connection.closed || connection.closing;
  }

  /** A token that doesn't hold: `4004`, and it counts against its IP (`AUTH_FAILURES`). */
  function refuseToken(connection: Connection): null {
    closeConnection(connection, ApiCloseCode.AUTHENTICATION_FAILED);
    countAuthFailure(connection.ip).catch(logFailure('count a failed token check'));
    return null;
  }

  /**
   * The token's bot, or null after closing with `4004`. Null too if the socket closed. An IP
   * past the ceiling of failed checks (U20) is closed with `4008` before anything is asked.
   */
  async function admit(
    connection: Connection,
    token: string,
    watch: Laps = NO_STOPWATCH,
  ): Promise<AuthenticatedBot | null> {
    if (authBlockedFor(connection.ip) > 0) {
      closeConnection(connection, ApiCloseCode.RATE_LIMITED);
      return null;
    }
    const applicationId = applicationIdOfToken(token);
    if (applicationId === null) return refuseToken(connection);
    connection.applicationId = applicationId;
    const bot = await authenticateBot(token);
    watch.lap('auth');
    if (abandoned(connection)) return null;
    if (bot === null) return refuseToken(connection);
    return bot;
  }

  async function onIdentify(connection: Connection, identify: IdentifyData): Promise<void> {
    // From the valid `IDENTIFY` to the `READY` written and the last `GUILD_CREATE` (docs/01).
    const watch = createStopwatch();
    const bot = await admit(connection, identify.token, watch);
    if (bot === null) return;

    const problem = identifyProblem(identify, bot.flags);
    if (problem !== null) {
      closeConnection(connection, problem);
      return;
    }
    const allowed = await spendIdentify(bot.applicationId);
    watch.lap('limits');
    if (abandoned(connection)) return;
    if (!allowed) {
      closeConnection(connection, ApiCloseCode.RATE_LIMITED);
      return;
    }

    const session = newSession(randomUUID().replaceAll('-', ''), bot, {
      intents: identify.intents,
      largeThreshold: identify.large_threshold,
      status: presenceStatusOf(identify.presence?.status),
    });
    sessions.set(session.id, session);
    session.connection = connection;
    connection.session = session;
    connection.handshaking = false;

    // Its owner and intents in Valkey, at the same time (Klang 0.0.27): they only matter to a
    // later `RESUME`, and the subscription doesn't wait for them.
    const [{ servers, data }] = await Promise.all([
      subscribeSession(session, watch),
      rememberSession(session),
    ]);
    if (session.closed) return;
    watch.lap('session');

    // The READY, then a GUILD_CREATE per server, then whatever arrived meanwhile. The READY isn't
    // replayable: a resume from before it identifies again.
    const ready = readyData({
      user: toApiUser(session.user, { self: true }),
      guildIds: servers.map((server) => server.id),
      sessionId: session.id,
      resumeGatewayUrl: options.publicUrl,
      application: toApiReadyApplication({ id: bot.applicationId.toString(), flags: bot.flags }),
      shard: identify.shard,
    });
    await dispatchNow(session, 'READY', serializePayload(ready), false, watch);
    if (receivesEvent(session.intents, 'GUILD_CREATE')) {
      // Built all at once (Klang 0.0.27: each one waited for its threads in Postgres before the
      // next one started) and sent in order.
      const creates = await Promise.all(
        servers.map(async (view) => {
          const serverData = data.get(view.id);
          return serverData === undefined ? null : guildCreateFor(session, view, serverData);
        }),
      );
      for (const payload of creates) {
        if (payload === null || isClosed(session)) continue;
        await dispatchNow(session, 'GUILD_CREATE', payload);
      }
    }
    watch.lap('guild_creates');
    const timing = watch.finish();
    await flushPending(session);
    if (isClosed(session)) return;
    metrics.identified();
    metrics.readyObserved(timing);
    await afterHandshake(session);
    logger.info(
      {
        sessionId: session.id,
        applicationId: bot.applicationId.toString(),
        guilds: servers.length,
      },
      'bot session ready',
    );
  }

  // --- RESUME -------------------------------------------------------------------------------

  /** The resume failed: `INVALID_SESSION` (false), and the connection may `IDENTIFY` again. */
  function invalidSession(connection: Connection): void {
    connection.handshaking = false;
    connection.applicationId = null;
    connection.waitingSince = Date.now();
    send(connection, invalidSessionFrame(false));
  }

  async function onResume(
    connection: Connection,
    resume: { token: string; session_id: string; seq: number },
  ): Promise<void> {
    // From the valid `RESUME` to the `RESUMED` written, the replay included (docs/01).
    const watch = createStopwatch();
    const bot = await admit(connection, resume.token, watch);
    if (bot === null) return;
    // 20 a minute per application (limits.ts, `RESUMES`); past it, it has to `IDENTIFY`, which
    // has its own limits. After the token: someone else's id in a forged token spends nothing.
    const allowed = await spendResume(bot.applicationId);
    watch.lap('limits');
    if (abandoned(connection)) return;
    if (!allowed) {
      logger.warn({ applicationId: bot.applicationId.toString() }, 'too many resumes');
      invalidSession(connection);
      return;
    }

    // Whoever resumes has to be its application: knowing a session id isn't enough.
    const owner = await buffer.ownerOf(resume.session_id);
    watch.lap('owner');
    if (abandoned(connection)) return;
    if (owner === null || owner !== bot.applicationId) {
      invalidSession(connection);
      return;
    }

    const local = sessions.get(resume.session_id);
    if (local !== undefined && !local.closed && local.applicationId === bot.applicationId) {
      if (lostIntents(connection, local.intents, bot)) {
        teardownSession(local, { dropBuffer: true });
        return;
      }
      await resumeHere(connection, local, resume.seq, watch);
    } else {
      await resumeFromElsewhere(connection, bot, resume.session_id, resume.seq, watch);
    }
  }

  /**
   * The intents are checked again on `RESUME` (a connected bot keeps what it had): if the portal
   * switched off a privileged one the session uses, it closes with `4014` and has to identify.
   */
  function lostIntents(connection: Connection, intents: number, bot: AuthenticatedBot): boolean {
    const problem = intentsProblem(intents, bot.flags);
    if (problem === null) return false;
    closeConnection(connection, problem);
    return true;
  }

  /** The session lives here: it moves to this connection, keeping its numbering. */
  async function resumeHere(
    connection: Connection,
    session: Session,
    seq: number,
    watch: Stopwatch,
  ): Promise<void> {
    if (seq > session.seq) {
      closeConnection(connection, ApiCloseCode.INVALID_SEQ);
      return;
    }
    const previous = session.connection;
    if (previous !== null && previous !== connection) {
      previous.session = null;
      closeConnection(previous, ApiCloseCode.UNKNOWN_ERROR);
    }
    if (session.detachTimer !== null) clearTimeout(session.detachTimer);
    session.detachTimer = null;
    session.connection = connection;
    connection.session = session;
    connection.handshaking = false;
    session.pending = [];

    await session.lastMirror;
    const buffered = await buffer.readResumeBuffer(session.id, seq);
    watch.lap('buffer');
    if (connection.closed) return;
    if (buffered === null) {
      connection.session = null;
      session.connection = null;
      teardownSession(session, { dropBuffer: true });
      invalidSession(connection);
      return;
    }
    await replay(session, buffered.frames, watch);
  }

  /**
   * The session was another instance's (or this one's before a restart): it's rebuilt here from
   * what Valkey keeps (its owner, its intents, its buffer) and the views, and the other instance
   * is told to let it go. What was published while nobody served it is lost: the bot sees it in
   * `GET …/messages`, as after any long cut.
   */
  async function resumeFromElsewhere(
    connection: Connection,
    bot: AuthenticatedBot,
    sessionId: string,
    seq: number,
    watch: Stopwatch,
  ): Promise<void> {
    const rawMeta = await valkey.get(metaKey(sessionId));
    if (abandoned(connection)) return;
    const meta = parseMeta(rawMeta);
    if (meta === null) {
      invalidSession(connection);
      return;
    }
    if (lostIntents(connection, meta.intents, bot)) return;
    await valkey.publish(
      userChannel(bot.applicationId),
      JSON.stringify({
        event: SESSIONS_CLOSED_EVENT,
        data: { sessionIds: [sessionId], instanceId, code: ApiCloseCode.UNKNOWN_ERROR },
      }),
    );
    const session = newSession(sessionId, bot, meta);
    sessions.set(sessionId, session);
    session.connection = connection;
    connection.session = session;
    connection.handshaking = false;

    watch.lap('session');
    await subscribeSession(session, watch);
    if (session.closed) return;
    const buffered = await buffer.readResumeBuffer(sessionId, seq);
    watch.lap('buffer');
    if (connection.closed) return;
    if (buffered === null) {
      connection.session = null;
      session.connection = null;
      teardownSession(session, { dropBuffer: true });
      invalidSession(connection);
      return;
    }
    session.seq = buffered.lastSeq;
    await rememberSession(session);
    watch.lap('session');
    await replay(session, buffered.frames, watch);
  }

  /** Writes what the bot missed, then `RESUMED`, then what arrived meanwhile. */
  async function replay(
    session: Session,
    frames: readonly string[],
    watch: Stopwatch,
  ): Promise<void> {
    for (const frame of frames) write(session.connection, frame);
    watch.lap('replay');
    // An object, as Discord's: discord.py writes into it, and crashes on `null`.
    await dispatchNow(session, 'RESUMED', '{}', true, watch);
    const timing = watch.finish();
    await flushPending(session);
    if (session.closed) return;
    await buffer.touchBuffer(session.id);
    metrics.resumed();
    metrics.resumeObserved(timing);
    await afterHandshake(session, true);
    logger.info({ sessionId: session.id, replayed: frames.length }, 'bot session resumed');
  }

  function parseMeta(
    raw: string | null,
  ): { intents: number; largeThreshold: number; status: PresenceStatus } | null {
    if (raw === null) return null;
    try {
      const meta = JSON.parse(raw) as {
        intents?: unknown;
        largeThreshold?: unknown;
        status?: unknown;
      };
      if (typeof meta.intents !== 'number' || typeof meta.largeThreshold !== 'number') return null;
      return {
        intents: meta.intents,
        largeThreshold: meta.largeThreshold,
        status: presenceStatusOf(typeof meta.status === 'string' ? meta.status : undefined),
      };
    } catch {
      return null;
    }
  }

  // --- The view diff ------------------------------------------------------------------------

  /** Pending rebuilds by guild, gathered for `VIEWS_DEBOUNCE_MS`. */
  const pendingViews = new Set<string>();
  let viewsTimer: NodeJS.Timeout | null = null;

  function scheduleRebuild(guildId: string): void {
    if (!subscriptions.hasGuild(guildId)) return;
    pendingViews.add(guildId);
    viewsTimer ??= setTimeout(() => {
      viewsTimer = null;
      const batch = [...pendingViews];
      pendingViews.clear();
      for (const id of batch) {
        queue.run(() => rebuild(id), logFailure('rebuild a server view'));
      }
    }, VIEWS_DEBOUNCE_MS);
  }

  /**
   * Rebuilds the server's view for every bot here and sends each session what changed (the
   * diff), or `GUILD_DELETE` if it's no longer a member. In the event queue.
   */
  async function rebuild(guildId: string): Promise<void> {
    pendingViews.delete(guildId);
    const local = [...(subscriptions.sessionsOfGuild(guildId) ?? [])].flatMap((sessionId) => {
      const session = sessions.get(sessionId);
      return session === undefined || session.dms.has(guildId) ? [] : [session];
    });
    if (local.length === 0) return;

    const botIds = [...new Set(local.map((session) => session.applicationId))];
    const rebuilt = await memberViewsOf(db, guildId, botIds, timeouts);
    if (rebuilt === null) {
      // The server is gone (deleted, or suspended by the staff): out of it.
      const batch = new Batch();
      for (const session of local) leaveGuild(batch, session, guildId);
      await batch.finish();
      return;
    }
    const cache = guildCaches.get(guildId);
    if (cache !== undefined) updateGuildData(cache, rebuilt.data);

    const batch = new Batch();
    /** The text channels each session has just come to see: their threads go after (below). */
    const gained = new Map<Session, string[]>();
    for (const session of local) {
      if (session.pending !== null) {
        session.dirty.add(guildId);
        continue;
      }
      const before = session.guilds.get(guildId);
      const view = rebuilt.views.get(session.applicationId) ?? null;
      if (view === null) {
        leaveGuild(batch, session, guildId);
        continue;
      }
      // Not in its list yet: its GUILD_CREATE comes through its own channel (installing).
      if (before === undefined) continue;
      const after = snapshotOf(view, rebuilt.data);
      session.guilds.set(guildId, after);
      // Each event with its own intent: `GUILDS`, or `GUILD_EXPRESSIONS` for the emojis and
      // stickers (0.0.27).
      for (const event of diffSnapshots(before, after)) {
        if (!receivesEvent(session.intents, event.t)) continue;
        batch.send(session, event.t, serializePayload(event.d));
      }
      const newText = view.channels
        .filter((channel) => channel.type === 'text' && !before.channels.has(channel.id))
        .map((channel) => channel.id);
      if (newText.length > 0 && receivesEvent(session.intents, 'THREAD_LIST_SYNC')) {
        gained.set(session, newText);
      }
    }
    if (gained.size > 0) await syncThreadLists(batch, guildId, gained);
    await batch.finish();
  }

  /**
   * `THREAD_LIST_SYNC` (0.0.28, U6): the active threads of the text channels a bot has just come
   * to see (a role or an overwrite gave it access), right after their `CHANNEL_CREATE`, with its
   * own thread members among them. One query for the threads of every session's new channels; one
   * more per session that gets some, for what it follows. Only when there are threads: a channel
   * created a moment ago has none, and Discord sends nothing then either. Outside the fanout: in
   * the rebuild, which already reads Postgres.
   */
  async function syncThreadLists(
    batch: Batch,
    guildId: string,
    gained: ReadonlyMap<Session, readonly string[]>,
  ): Promise<void> {
    const all = [...new Set([...gained.values()].flat())];
    const threads = await activeThreadsOf(all);
    if (threads.length === 0) return;
    const cache = guildCaches.get(guildId);
    for (const [session, channelIds] of gained) {
      const mine = threads.filter((thread) => channelIds.includes(thread.parentId));
      if (mine.length === 0 || session.closed) continue;
      const follows = await threadFollowsOf(
        session.applicationId,
        mine.map((thread) => thread.id),
      );
      batch.send(
        session,
        'THREAD_LIST_SYNC',
        serializePayload(
          toApiThreadListSyncEvent({
            guildId,
            channelIds,
            threads: mine.map((thread) =>
              toApiThread(thread, { rateLimitPerUser: cache?.rateLimitOf(thread.parentId) }),
            ),
            members: follows.map((follow) =>
              toApiThreadMember({
                threadId: follow.threadId,
                userId: session.applicationId,
                joinedAt: follow.joinedAt,
              }),
            ),
          }),
        ),
      );
    }
  }

  /** `GUILD_DELETE` (it left, was removed, or the server is gone) and it stops listening. */
  function leaveGuild(batch: Batch, session: Session, guildId: string): void {
    if (!session.guilds.has(guildId)) return;
    if (receivesEvent(session.intents, 'GUILD_DELETE')) {
      batch.send(session, 'GUILD_DELETE', serializePayload(toApiUnavailableGuild(guildId, false)));
    }
    releaseGuild(session, guildId);
  }

  // --- The fanout ---------------------------------------------------------------------------

  subscriber.on('message', (channel: string, raw: string) => {
    if (channel === BOT_TOKEN_REVOKED_CHANNEL) {
      onTokenRevoked(raw);
      return;
    }
    const interactionsOf = interactionsApplicationOf(channel);
    if (interactionsOf !== null) {
      onInteraction(interactionsOf, raw).catch(logFailure('deliver an interaction'));
      return;
    }
    if (!channel.startsWith('guild:') && !channel.startsWith('user:')) return;
    queue.run(() => fanout(channel, raw), logFailure('fan out an event'));
  });

  async function fanout(channel: string, raw: string): Promise<void> {
    const startedAt = Date.now();
    const parsed = parsePublishedEvent(raw);
    if (parsed === null) return;
    if (channel.startsWith('user:')) await onUserEvent(channel.slice('user:'.length), parsed);
    else await onGuildEvent(channel, channel.slice('guild:'.length), parsed);
    metrics.fanoutObserved(Date.now() - startedAt);
  }

  function localSessions(ids: ReadonlySet<string> | undefined): Session[] {
    return [...(ids ?? [])].flatMap((id) => {
      const session = sessions.get(id);
      return session === undefined || session.closed ? [] : [session];
    });
  }

  /** What arrives on a bot's own channel: installs, removals, its user, its DMs. */
  async function onUserEvent(botId: string, parsed: PublishedEvent): Promise<void> {
    const local = localSessions(subscriptions.sessionsOfUser(botId));
    if (local.length === 0) return;

    switch (parsed.event as string) {
      case GatewayEvent.GUILD_CREATE: {
        // Installed in a server (U5): its view, as the API built it for the bot.
        const view = parsed.data as Server;
        for (const session of local) await install(session, view.id);
        return;
      }
      case GatewayEvent.GUILD_DELETE: {
        const { id } = parsed.data as { id: string };
        const batch = new Batch();
        for (const session of local) leaveGuild(batch, session, id);
        await batch.finish();
        return;
      }
      case GatewayEvent.AUTOMOD_RULE_CREATE:
      case GatewayEvent.AUTOMOD_RULE_UPDATE:
      case GatewayEvent.AUTOMOD_RULE_DELETE: {
        // AutoMod (0.0.27, U12): the API sends them only to the bots that can manage the
        // server, on their own channel. `AUTO_MODERATION_CONFIGURATION`.
        const rule = parsed.data as AutomodRule;
        const context = guildCaches.get(rule.guildId)?.context ?? {
          guildId: rule.guildId,
          everyoneRoleId: rule.guildId,
        };
        const translated = translateAutomodRuleEvent(parsed.event, rule, context);
        if (translated === null) return;
        const payload = serializePayload(translated.data);
        const batch = new Batch();
        for (const session of local) {
          if (!session.guilds.has(rule.guildId)) continue;
          if (!receivesEvent(session.intents, translated.name)) continue;
          batch.send(session, translated.name, payload);
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.AUTOMOD_ACTION_EXECUTION: {
        // What the person wrote only with `MESSAGE_CONTENT`, as in Discord: two variants.
        const execution = parsed.data as AutomodExecutionPayload;
        const name = 'AUTO_MODERATION_ACTION_EXECUTION';
        const payloads = new Map<boolean, string | null>();
        const payloadOf = (withContent: boolean): string | null => {
          if (!payloads.has(withContent)) {
            const data = toApiAutoModExecution(execution, withContent);
            payloads.set(withContent, data === null ? null : serializePayload(data));
          }
          return payloads.get(withContent) ?? null;
        };
        const batch = new Batch();
        for (const session of local) {
          if (!session.guilds.has(execution.guildId)) continue;
          if (!receivesEvent(session.intents, name)) continue;
          const payload = payloadOf((session.intents & ApiIntent.MESSAGE_CONTENT) !== 0);
          if (payload !== null) batch.send(session, name, payload);
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.AUDIT_LOG_ENTRY_CREATE: {
        // A row of a server's audit log (0.0.28, U6): the API sends it only to the bots that can
        // read the log, on their own channel. `GUILD_MODERATION`, as Discord.
        const entry = parsed.data as AuditLogEntryPayload;
        const cache = guildCaches.get(entry.guildId);
        if (cache === undefined) return;
        const converted = toApiAuditLogEntry(
          {
            ...cache.context,
            roles: new Map(cache.data.roles.map((role) => [role.id.toString(), role.name])),
          },
          {
            id: entry.id,
            actorId: entry.actorId,
            action: entry.action,
            targetId: entry.targetId,
            changes: entry.changes,
          },
        );
        if (converted === null) return;
        const name = 'GUILD_AUDIT_LOG_ENTRY_CREATE';
        const payload = serializePayload(toApiAuditLogEntryEvent(entry.guildId, converted));
        const batch = new Batch();
        for (const session of local) {
          if (!session.guilds.has(entry.guildId)) continue;
          if (!receivesEvent(session.intents, name)) continue;
          batch.send(session, name, payload);
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.THREAD_MEMBERS_UPDATE: {
        // Who followed or unfollowed a thread (0.0.28, U6): the API sends it to the bots that see
        // its channel. Someone else's only with `GUILD_MEMBERS`, the bot's own always, as Discord.
        const change = parsed.data as ThreadMembersPayload;
        const cache = guildCaches.get(change.guildId);
        const name = 'THREAD_MEMBERS_UPDATE';
        const payload = serializePayload(
          toApiThreadMembersUpdateEvent(
            change,
            cache === undefined
              ? undefined
              : { context: cache.context, of: (userId) => cache.members.get(userId) },
          ),
        );
        const batch = new Batch();
        for (const session of local) {
          if (!session.guilds.has(change.guildId)) continue;
          if (!receivesEvent(session.intents, name)) continue;
          const self = session.applicationId.toString();
          const own =
            change.added.some((added) => added.userId === self) || change.removedIds.includes(self);
          if (!own && (session.intents & ApiIntent.GUILD_MEMBERS) === 0) continue;
          batch.send(session, name, payload);
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.USER_UPDATE: {
        const user = parsed.data as PublicUser;
        const batch = new Batch();
        for (const session of local) {
          session.user = { ...session.user, ...userFields(user) };
          batch.send(
            session,
            'USER_UPDATE',
            serializePayload(toApiUser(session.user, { self: true })),
          );
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.GUILD_BAN_ADD:
      case GatewayEvent.GUILD_BAN_REMOVE: {
        // A ban in a server where the bot can ban: the API sends it to the moderators' own
        // channels (docs/03), the bot's among them. `GUILD_MODERATION`.
        const { guildId } = parsed.data as { guildId: string };
        const translated = translateGuildEvent(parsed.event, parsed.data, {
          guildId,
          private: false,
          memory: guildCaches.get(guildId) ?? null,
          recent,
        });
        if (translated === null || translated === 'rebuild' || isTranslatedList(translated)) {
          return;
        }
        const payload = serializePayload(translated.data);
        const batch = new Batch();
        for (const session of local) {
          if (!session.guilds.has(guildId)) continue;
          if (!receivesEvent(session.intents, translated.name)) continue;
          batch.send(session, translated.name, payload);
        }
        await batch.finish();
        return;
      }
      case GatewayEvent.CHANNEL_CREATE: {
        // A DM opened with the bot: it listens to it. Discord sends no CHANNEL_CREATE for DMs.
        const { guildId } = parsed.data as { guildId: string };
        for (const session of local) {
          session.dms.add(guildId);
          await subscriptions.addGuilds([BigInt(guildId)], session.id);
        }
        return;
      }
      case GatewayEvent.CHANNEL_DELETE: {
        const { guildId, closed } = parsed.data as { guildId: string; closed?: boolean };
        if (closed === true) return;
        for (const session of local) if (session.dms.has(guildId)) releaseGuild(session, guildId);
        return;
      }
      case SESSIONS_CLOSED_EVENT: {
        const notice = parsed.data as {
          sessionIds?: unknown;
          instanceId?: unknown;
          code?: unknown;
        };
        if (notice.instanceId === instanceId || !Array.isArray(notice.sessionIds)) return;
        const code = typeof notice.code === 'number' ? notice.code : ApiCloseCode.UNKNOWN_ERROR;
        for (const session of local) {
          if (!notice.sessionIds.includes(session.id)) continue;
          // Resumed elsewhere (or evicted): this instance lets it go, without its buffer only
          // if it was evicted.
          const connection = session.connection;
          session.connection = null;
          if (connection !== null) {
            connection.session = null;
            closeConnection(connection, code);
          }
          teardownSession(session, { dropBuffer: notice.instanceId === null });
        }
        return;
      }
      default:
        return;
    }
  }

  function userFields(user: PublicUser): UserSource {
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      bannerUrl: user.bannerUrl,
      accentColor: user.accentColor,
      flags: user.flags,
      ...(user.bot === true ? { bot: true } : {}),
    };
  }

  /** The bot was installed in a server: it listens to it and gets its `GUILD_CREATE`. */
  async function install(session: Session, guildId: string): Promise<void> {
    if (session.guilds.has(guildId)) {
      scheduleRebuild(guildId);
      return;
    }
    await subscriptions.addGuilds([BigInt(guildId)], session.id);
    const rebuilt = await memberViewsOf(db, guildId, [session.applicationId], timeouts);
    const view = rebuilt?.views.get(session.applicationId) ?? null;
    if (rebuilt === null || view === null || session.closed) {
      subscriptions.releaseGuild(session.id, guildId);
      return;
    }
    const payload = await guildCreateFor(session, view, rebuilt.data);
    if (!receivesEvent(session.intents, 'GUILD_CREATE')) return;
    await dispatchOne(session, 'GUILD_CREATE', payload);
  }

  /** Serializes each variant of a dispatch once, whoever gets it. */
  class Variants {
    private readonly cache = new Map<string, string>();

    of(key: string, make: () => unknown): string {
      let payload = this.cache.get(key);
      if (payload === undefined) {
        payload = serializePayload(make());
        this.cache.set(key, payload);
      }
      return payload;
    }
  }

  async function onGuildEvent(
    channel: string,
    guildId: string,
    parsed: PublishedEvent,
  ): Promise<void> {
    // A view rebuild pending for this server goes first: a message from a channel created a
    // moment ago reaches the bot after its CHANNEL_CREATE, never before.
    if (pendingViews.has(guildId)) await rebuild(guildId);

    const local = localSessions(subscriptions.sessionsOfGuild(guildId));
    if (local.length === 0) return;

    if (parsed.event === GatewayEvent.GUILD_DELETE) {
      const batch = new Batch();
      for (const session of local) leaveGuild(batch, session, guildId);
      await batch.finish();
      return;
    }

    const isDm = local.some((session) => session.dms.has(guildId));
    const translated = translateGuildEvent(parsed.event, parsed.data, {
      guildId,
      private: isDm,
      visibleIn: parsed.visibleIn,
      memory: isDm ? null : (guildCaches.get(guildId) ?? null),
      recent,
    });
    if (translated === 'rebuild') {
      scheduleRebuild(guildId);
      return;
    }
    if (translated === null) return;
    const dispatches = isTranslatedList(translated) ? translated : [translated];

    // Phase 4's filter, the same as the people's: without VIEW_CHANNEL, nothing from there.
    const scope = eventScopeOf(channel, parsed);
    const visible =
      scope === null
        ? null
        : await permissions.whoCanView(
            [...new Set(local.map((session) => session.applicationId))],
            scope.guildId,
            scope.channelId,
          );

    const batch = new Batch();
    for (const item of dispatches) {
      const variants = new Variants();
      for (const session of local) {
        if (visible !== null && visible.get(session.applicationId) !== true) continue;
        const self = item.about === session.applicationId.toString();
        if (!receivesEvent(session.intents, item.name, { private: item.private, self })) {
          continue;
        }
        batch.send(session, item.name, payloadFor(session, item, variants));
      }
    }
    await batch.finish();
  }

  /**
   * The payload a session gets: the same for everyone, except messages without
   * `MESSAGE_CONTENT` (docs/12, 12.5), which go emptied unless they're the bot's own, mention it
   * or are in its DM. At most four variants (the message and the one it answers).
   */
  function payloadFor(session: Session, translated: Translated, variants: Variants): string {
    const message: ApiMessageEvent | undefined = translated.message;
    if (message === undefined) return variants.of('', () => translated.data);
    const reader = {
      intents: session.intents,
      botId: compatId(session.applicationId),
      private: isPrivateChannelType(message.channel_type),
    };
    if ((session.intents & ApiIntent.MESSAGE_CONTENT) !== 0) {
      return variants.of('', () => translated.data);
    }
    const referenced = message.referenced_message;
    const key = `${String(readsContent(reader, message))}:${String(
      referenced == null ? true : readsContent(reader, referenced),
    )}`;
    return variants.of(key, () => filterMessageContent(reader, message));
  }

  // --- Interactions (0.0.26) ----------------------------------------------------------------

  /**
   * The applications with a session here, subscribed to their interactions channel
   * (`app:{id}:interactions`, `interactionsChannel`): one subscription per application and
   * process, with its first local session and until its last one goes. Not a pattern
   * (`app:*:interactions`): every instance would then get every interaction of every bot, and
   * with one bot gateway per region that's work that grows with all the bots, not with this
   * instance's. Valkey sends each one only where its bot is connected.
   */
  const interactionApps = new Set<string>();

  async function listenToInteractions(applicationId: bigint): Promise<void> {
    const key = applicationId.toString();
    if (interactionApps.has(key)) return;
    interactionApps.add(key);
    await subscriber.subscribe(interactionsChannel(applicationId));
  }

  function stopListeningToInteractions(applicationId: bigint): void {
    if (!interactionApps.delete(applicationId.toString())) return;
    subscriber.unsubscribe(interactionsChannel(applicationId)).catch(logFailure('unsubscribe'));
  }

  /** `app:{id}:interactions` → the id, or null if it isn't that channel. */
  function interactionsApplicationOf(channel: string): string | null {
    if (!channel.startsWith('app:') || !channel.endsWith(':interactions')) return null;
    const id = channel.slice('app:'.length, -':interactions'.length);
    return /^\d{1,20}$/.test(id) ? id : null;
  }

  /**
   * An interaction the API published (`{ "d": <Discord's interaction> }`, built and serialized
   * once there): `INTERACTION_CREATE` to **one** session of the application, as Discord sends it
   * to one shard. With `shards: 1` and up to two sessions (a bot restarting), the most recent one
   * (`newestSession`, across instances): only the instance that holds it sends it, so it never
   * arrives twice. Numbered and kept in the resume buffer like any event; no intent needed. Not
   * through the fanout's queue: nothing in it has to wait for a view rebuild.
   */
  async function onInteraction(applicationId: string, raw: string): Promise<void> {
    const local = localSessions(subscriptions.sessionsOfUser(applicationId));
    if (local.length === 0) return;
    // The API writes exactly `{"d":…}`: `d` goes into the frame as it came, not serialized again.
    if (!raw.startsWith('{"d":') || !raw.endsWith('}')) return;
    const payload = raw.slice('{"d":'.length, -1);
    const newest = await newestSession(BigInt(applicationId));
    // Not in the order yet (identifying right now) or Valkey didn't answer: this instance's latest.
    const target =
      newest === null ? local[local.length - 1] : local.find((session) => session.id === newest);
    if (target === undefined) return;
    await dispatchOne(target, 'INTERACTION_CREATE', payload);
  }

  // --- Revocation ---------------------------------------------------------------------------

  /** `bot:token-revoked`: out, with `4004`, every connection of that application, at once. */
  function onTokenRevoked(raw: string): void {
    let applicationId: bigint;
    try {
      const notice = JSON.parse(raw) as { applicationId?: unknown };
      if (typeof notice.applicationId !== 'string' || !/^\d+$/.test(notice.applicationId)) return;
      applicationId = BigInt(notice.applicationId);
    } catch {
      return;
    }
    for (const connection of connections.values()) {
      const owner = connection.session?.applicationId ?? connection.applicationId;
      if (owner === applicationId) closeConnection(connection, ApiCloseCode.AUTHENTICATION_FAILED);
    }
    for (const session of sessions.values()) {
      if (session.applicationId === applicationId) teardownSession(session, { dropBuffer: true });
    }
    logger.info({ applicationId: applicationId.toString() }, 'bot token revoked');
  }

  // --- Frames from the bot ------------------------------------------------------------------

  function onFrame(connection: Connection, text: string): void {
    const now = Date.now();
    if (!consumeLocal(connection.frames, FRAMES, now)) {
      logger.warn({ connectionId: connection.id }, 'too many frames, closing');
      closeConnection(connection, ApiCloseCode.RATE_LIMITED);
      return;
    }
    let frame: { op: number; d?: unknown };
    try {
      const parsed = incomingFrameSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error('not a frame');
      frame = parsed.data;
    } catch {
      closeConnection(connection, ApiCloseCode.DECODE_ERROR);
      return;
    }

    const session = connection.session;
    switch (frame.op) {
      case ApiGatewayOp.HEARTBEAT: {
        if (!heartbeatDataSchema.safeParse(frame.d ?? null).success) {
          closeConnection(connection, ApiCloseCode.DECODE_ERROR);
          return;
        }
        connection.lastHeartbeat = now;
        connection.heartbeatRequested = false;
        send(connection, heartbeatAckFrame());
        if (session !== null) {
          void Promise.all([
            buffer.touchBuffer(session.id),
            valkey.expire(metaKey(session.id), RESUME_BUFFER_TTL_SECONDS),
            refreshPresence(session.applicationId, session.status),
            touchSession(session.applicationId),
          ]).catch(logFailure('heartbeat'));
        }
        return;
      }
      case ApiGatewayOp.IDENTIFY:
      case ApiGatewayOp.RESUME: {
        if (session !== null || connection.handshaking) {
          closeConnection(connection, ApiCloseCode.ALREADY_AUTHENTICATED);
          return;
        }
        if (frame.op === ApiGatewayOp.IDENTIFY) {
          const identify = identifyDataSchema.safeParse(frame.d);
          if (!identify.success) {
            closeConnection(connection, ApiCloseCode.DECODE_ERROR);
            return;
          }
          connection.handshaking = true;
          onIdentify(connection, identify.data).catch(handshakeFailed(connection));
        } else {
          const resume = resumeDataSchema.safeParse(frame.d);
          if (!resume.success) {
            // A library resuming a session it never got (discord.py after a refused
            // `IDENTIFY`): `INVALID_SESSION` (false), as Discord, and it identifies again.
            if (isResumeWithoutSession(frame.d)) {
              invalidSession(connection);
              return;
            }
            closeConnection(connection, ApiCloseCode.DECODE_ERROR);
            return;
          }
          connection.handshaking = true;
          onResume(connection, resume.data).catch(handshakeFailed(connection));
        }
        return;
      }
      case ApiGatewayOp.PRESENCE_UPDATE: {
        if (session === null) {
          closeConnection(connection, ApiCloseCode.NOT_AUTHENTICATED);
          return;
        }
        const presence = presenceDataSchema.safeParse(frame.d);
        if (!presence.success) {
          closeConnection(connection, ApiCloseCode.DECODE_ERROR);
          return;
        }
        // Each one goes to all its servers: past its own bucket, it's ignored.
        if (!consumeLocal(session.presence, PRESENCE_BUCKET, now)) return;
        const status = presenceStatusOf(presence.data.status);
        if (status === session.status) return;
        session.status = status;
        void refreshPresence(session.applicationId, status)
          .then(() =>
            announcePresence(
              session.applicationId,
              [...session.guilds.keys(), ...session.dms],
              status,
            ),
          )
          .catch(logFailure('change a bot presence'));
        return;
      }
      case ApiGatewayOp.VOICE_STATE_UPDATE:
      case ApiGatewayOp.REQUEST_GUILD_MEMBERS:
        // After 0.0.25 (docs/12, 14.4): accepted and ignored, so a library doesn't reconnect.
        if (session === null) closeConnection(connection, ApiCloseCode.NOT_AUTHENTICATED);
        return;
      default:
        closeConnection(
          connection,
          session === null ? ApiCloseCode.NOT_AUTHENTICATED : ApiCloseCode.UNKNOWN_OPCODE,
        );
    }
  }

  /** An `IDENTIFY` or `RESUME` that failed halfway (Postgres or Valkey): `4000`, try again. */
  function handshakeFailed(connection: Connection): (error: unknown) => void {
    return (error: unknown) => {
      logger.error({ err: error, connectionId: connection.id }, 'failed to identify or resume');
      captureError(error, 'handshake');
      connection.handshaking = false;
      const session = connection.session;
      if (session !== null) {
        connection.session = null;
        session.connection = null;
        teardownSession(session, { dropBuffer: true });
      }
      closeConnection(connection, ApiCloseCode.UNKNOWN_ERROR);
    };
  }

  // --- The WebSocket ------------------------------------------------------------------------

  /** What the URL asks for: the close code if it's wrong, and the compression. */
  function readQuery(query: string): Pick<SocketData, 'refused' | 'compression'> {
    const params = Object.fromEntries(new URLSearchParams(query));
    const parsed = gatewayQuerySchema.safeParse(params);
    if (!parsed.success) {
      const versionWrong = parsed.error.issues.some((issue) => issue.path[0] === 'v');
      return {
        refused: versionWrong ? ApiCloseCode.INVALID_API_VERSION : ApiCloseCode.DECODE_ERROR,
        compression: null,
      };
    }
    if (!supportsGatewayVersion(parsed.data.v)) {
      return { refused: ApiCloseCode.INVALID_API_VERSION, compression: null };
    }
    if (parsed.data.compress === 'zstd-stream' && !ZSTD_AVAILABLE) {
      return { refused: ApiCloseCode.DECODE_ERROR, compression: null };
    }
    return { refused: null, compression: parsed.data.compress ?? null };
  }

  const websocket: WebSocketBehavior<SocketData> = {
    // No permessage-deflate: the bots' compression is the transport's (compression.ts).
    compression: 0,
    maxPayloadLength: MAX_INCOMING_BYTES,
    maxBackpressure: MAX_BACKPRESSURE_BYTES,
    // The heartbeat is ours: uWS knows nothing of the protocol.
    idleTimeout: 0,

    upgrade: (res: HttpResponse, req: HttpRequest, context: us_socket_context_t) => {
      // The real IP, as the people's gateway (docs/09, client IP): the trusted hops and, behind
      // Cloudflare, its `CF-Connecting-IP` only if whoever arrives really is Cloudflare.
      const forwardedFor = req.getHeader('x-forwarded-for');
      const cfConnectingIp = req.getHeader('cf-connecting-ip');
      const ip = ipBucketKey(
        realIp(
          {
            forwardedFor: forwardedFor === '' ? undefined : forwardedFor,
            remote: Buffer.from(res.getRemoteAddressAsText()).toString(),
            cfConnectingIp: cfConnectingIp === '' ? undefined : cfConnectingIp,
          },
          { hops: env.TRUST_PROXY_HOPS, behindCloudflare: env.BEHIND_CLOUDFLARE },
        ),
      );
      // Past the ceiling of failed token checks (U20): turned away before the upgrade, from
      // memory, without asking Valkey.
      const blocked = authBlockedFor(ip);
      if (blocked > 0) {
        metrics.connectionRefused();
        res
          .writeStatus('429 Too Many Requests')
          .writeHeader('retry-after', String(Math.ceil(blocked / 1000)))
          .end();
        return;
      }
      const query = readQuery(req.getQuery());
      res.upgrade<SocketData>(
        { connectionId: randomUUID(), ip, ...query },
        req.getHeader('sec-websocket-key'),
        req.getHeader('sec-websocket-protocol'),
        req.getHeader('sec-websocket-extensions'),
        context,
      );
    },

    open: (socket) => {
      const data = socket.getUserData();
      const now = Date.now();
      const connection: Connection = {
        id: data.connectionId,
        ip: data.ip,
        socket,
        encoder: data.compression === null ? null : createStreamEncoder(data.compression),
        outbox: Promise.resolve(),
        frames: fullLocalBucket(FRAMES, now),
        lastHeartbeat: now,
        heartbeatRequested: false,
        waitingSince: now,
        handshaking: false,
        applicationId: null,
        session: null,
        closing: false,
        closed: false,
      };
      connections.set(connection.id, connection);
      metrics.connectionOpened();
      if (data.refused !== null) {
        closeConnection(connection, data.refused);
        return;
      }
      send(connection, helloFrame(HEARTBEAT_INTERVAL_MS));
    },

    message: (socket, message) => {
      const connection = connections.get(socket.getUserData().connectionId);
      if (connection === undefined || connection.closed) return;
      onFrame(connection, Buffer.from(message).toString('utf8'));
    },

    close: (socket) => {
      const connection = connections.get(socket.getUserData().connectionId);
      metrics.connectionClosed();
      if (connection === undefined) return;
      connections.delete(connection.id);
      connection.closed = true;
      connection.socket = null;
      connection.encoder?.close();
      const session = connection.session;
      connection.session = null;
      if (session !== null && session.connection === connection) detach(session);
    },
  };

  /**
   * Dead connections: past the interval and a margin without a heartbeat, the server asks for one
   * (op 1); past another margin, out with `4000`, and the session waits for its `RESUME`.
   * Unidentified ones, after `IDENTIFY_TIMEOUT_MS`, with `4003`.
   */
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const connection of connections.values()) {
      if (connection.closed) continue;
      if (
        connection.session === null &&
        !connection.handshaking &&
        now - connection.waitingSince > IDENTIFY_TIMEOUT_MS
      ) {
        closeConnection(connection, ApiCloseCode.NOT_AUTHENTICATED);
        continue;
      }
      const quiet = now - connection.lastHeartbeat;
      if (quiet > HEARTBEAT_INTERVAL_MS + 2 * HEARTBEAT_GRACE_MS) {
        logger.info({ connectionId: connection.id }, 'no heartbeat, closing');
        closeConnection(connection, ApiCloseCode.UNKNOWN_ERROR);
      } else if (
        quiet > HEARTBEAT_INTERVAL_MS + HEARTBEAT_GRACE_MS &&
        !connection.heartbeatRequested
      ) {
        connection.heartbeatRequested = true;
        send(connection, heartbeatRequestFrame());
      }
    }
  }, 5_000);
  sweeper.unref();

  /**
   * Every ten minutes, one line per handshake kind with how long they took (`ready timing`):
   * `/metrics` is only reachable through the hosting platform's private network, and the logs
   * are not (docs/01, "Medir el READY"). Nothing if there was none, and never one line per
   * connection.
   */
  const stopTimingSummaries = scheduleTimingSummaries(
    metrics.handshakeWindows,
    (handshake, summary) => {
      logger.info({ handshake, count: summary.count, ...summary.phases }, 'ready timing');
    },
  );

  // --- Startup and shutdown -----------------------------------------------------------------

  async function listen(): Promise<void> {
    timeouts.onEnd((guildId) => {
      scheduleRebuild(guildId);
    });
    await subscriber.subscribe(BOT_TOKEN_REVOKED_CHANNEL);
    await permissions.listen(subscriber, (guildId) => {
      scheduleRebuild(guildId);
    });
  }

  /**
   * Graceful shutdown (a deploy): every bot gets `RECONNECT` (op 7) and a `4000`, and resumes on
   * the next instance with its buffer, which stays in Valkey.
   */
  async function shutdown(): Promise<void> {
    clearInterval(sweeper);
    stopTimingSummaries();
    const flushed: Promise<void>[] = [];
    for (const connection of connections.values()) {
      send(connection, reconnectFrame());
      closeConnection(connection, ApiCloseCode.UNKNOWN_ERROR);
      flushed.push(connection.outbox);
    }
    await Promise.race([
      Promise.all(flushed),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }

  return { websocket, listen, shutdown };
}

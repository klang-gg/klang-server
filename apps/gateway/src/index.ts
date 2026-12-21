/**
 * Gateway: WebSocket connections, event fanout and presence.
 *
 * This is where the product's performance is decided (docs/01-arquitectura.md), so there
 * are three non-negotiable rules, flagged in the code where they apply: serialize once per
 * event, zero Postgres queries in the fanout, and cut off the socket that can't keep up
 * before it degrades the others.
 */
import { randomUUID } from 'node:crypto';

import { eq, schema } from '@klang/db';
import {
  PERMISSIONS_INVALIDATION_CHANNEL,
  createSerialQueue,
  createStopwatch,
  createSubscriptionRegistry,
  createViewScheduler,
  dispatchFrame,
  eventScopeOf,
  guildIdsOf,
  memberViewsOf,
  parsePublishedEvent,
  scheduleTimingSummaries,
  serializePayload,
  userChannel,
  type EventScope,
  type Laps,
  type ViewTargets,
} from '@klang/gateway-core';
import {
  CLOSE_REASONS,
  CloseCode,
  GatewayEvent,
  HEARTBEAT_INTERVAL,
  IDENTIFY_TIMEOUT_MS,
  PLATFORM_BROADCAST_CHANNEL,
  channelDeletePayloadSchema,
  gatewaySessionsEvictedPayloadSchema,
  heartbeatAck,
  hello,
  invalidSession,
  isSessionRevoked,
  sessionsRevokedPayloadSchema,
} from '@klang/protocol';
import type {
  ClientActivity,
  ClientPresenceUpdate,
  ClientVoiceStateUpdate,
  RequestMembersPayload,
} from '@klang/protocol';
import {
  DEFAULT_PRESENCE_AUDIENCE,
  consumeLocal,
  presenceAudienceSchema,
  fullLocalBucket,
  userStatusSchema,
  type CustomStatus,
  type LocalBucket,
  type PresenceAudience,
  type PresenceStatus,
  type VoiceState,
} from '@klang/shared';
import { realIp } from '@klang/shared/server-only';
import {
  App,
  DEDICATED_COMPRESSOR_3KB,
  us_listen_socket_close,
  type WebSocket,
  type us_listen_socket,
} from 'uWebSockets.js';

import { accountDenial } from './account-check.js';
import { publicActivity, endedGame } from './activity.js';
import { announcePresence } from './announce.js';
import { loadBanners, receiveBanners } from './banners.js';
import { authenticated, initialState, nextSeq, receive, resumed } from './connection.js';
import type { ConnectionState } from './connection.js';
import { COVERS_CHANNEL, listenForCovers, coverOf } from './covers.js';
import {
  forgetCustomStatus,
  onCustomStatusExpired,
  onOwnUserUpdate,
  watchCustomStatus,
} from './custom-status.js';
import { db } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { memberPage, withMemberSlot } from './members.js';
import * as metrics from './metrics.js';
import { permissions } from './permissions.js';
import { preferencesOf } from './preferences.js';
import {
  addSession,
  publishedStatus,
  setActivity,
  clearActivity,
  refreshPresence,
  removeSession,
  type LiveSession,
} from './presence.js';
import {
  FRAMES,
  MEMBER_PAGES,
  MEMBER_SEARCH,
  PRESENCE,
  VOICE,
  connectRetryAfter,
} from './rate-limits.js';
import { buildReady } from './ready.js';
import { recordEndedGame } from './recent-games.js';
import { captureError, initSentry } from './sentry.js';
import { admitSession, forgetSessionOrder } from './session-cap.js';
import {
  bufferFrame,
  bufferFrames,
  markClosed,
  ownerOf,
  readResumeBuffer,
  rememberOwner,
  touchBuffer,
} from './sessions.js';
import { leaseSnowflake } from './snowflake.js';
import { timeouts } from './timeouts.js';
import { closeValkey, subscriber, valkey } from './valkey.js';
import { onSessionClosed, changeVoiceState, voiceStateOf } from './voice.js';
import { warmPool } from './warm-up.js';

// Before anything else, so that whatever fails on startup also gets reported (if there's a DSN).
await initSentry();

/**
 * A promise nobody awaited that fails (Valkey or Postgres down for a moment) used to bring
 * down the process, and with it every connection on the instance (0.0.22). Each one already
 * has its `.catch` where it's known; this is the net for whatever slips through: logged and
 * reported, and the gateway carries on.
 */
process.on('unhandledRejection', (reason: unknown) => {
  logger.error({ err: reason }, 'unhandled rejection');
  captureError(reason, 'unhandled');
});

/** Logs (and reports) a failure of something launched without awaiting it. */
function logFailure(what: string): (error: unknown) => void {
  return (error: unknown) => {
    logger.error({ err: error }, `failed to ${what}`);
    captureError(error, what);
  };
}

// Before generating any id: this process's snowflake generator, leased in Valkey
// (docs/02, IDs). Without a free one, the gateway doesn't start.
const generator = await leaseSnowflake();
// The global banners, in memory before the first READY (banners.ts; docs/03): every READY
// carries them without a query.
await loadBanners();
// Every statement of an IDENTIFY and a RESUME, prepared on each connection of the pool before
// the first socket (Klang 0.0.30, warm-up.ts; docs/01, "Medir el READY"): otherwise the
// first READYs on each connection pay an extra round trip per statement.
await warmPool().catch(logFailure('warm up the database pool'));

/** If a socket piles up more than this unsent, it's closed: a slow one doesn't degrade the rest. */
const MAX_BACKPRESSURE_BYTES = 1024 * 1024;

/** Margin before giving up on a connection that doesn't heartbeat. */
const HEARTBEAT_GRACE = 1.5;

/**
 * Below this, nothing is compressed.
 *
 * Compressing a twenty-byte frame saves nothing, and on top of that it swallowed the last
 * frame before a close: the client got a bare 1006 instead of the INVALID_SESSION with its
 * code. The READY, which is the big frame, is compressed.
 */
const COMPRESSION_THRESHOLD_BYTES = 1024;

interface SocketData {
  sessionId: string;
}

interface Session {
  id: string;
  socket: WebSocket<SocketData> | null;
  state: ConnectionState;
  userId: bigint | null;
  /**
   * The Better Auth session the ticket came from. When sessions are signed out (the
   * password, Settings › Security), the connections of the signed-out ones are closed
   * (`SESSIONS_REVOKED`). Null with a ticket from before it was stored.
   */
  authSessionId: string | null;
  lastHeartbeat: number;
  /**
   * The **chosen** status this session announces itself with. It's renewed with every
   * heartbeat, so it has to follow whatever is chosen in any other tab: otherwise, an old
   * tab's heartbeat would put back the previous one.
   */
  status: PresenceStatus;
  /**
   * The game this connection has said it has open (the desktop sends it), whether it's
   * fanned out or not. It's kept even if the person doesn't show it: if they turn
   * "Show what you’re playing" back on with the game open, it shows without waiting for the next op 3.
   */
  activity: ClientActivity | null;
  /** That game's cover, looked up when it arrived (covers.ts), or null. */
  cover: string | null;
  /**
   * This connection's op 3s, one at a time: looking up the cover waits for Postgres, and a
   * "no longer playing" arriving right behind would overtake the game (which would stay set)
   * and the game session that ends (which wouldn't be recorded).
   */
  presenceQueue: Promise<void>;
  /** Privacy › "Show what you’re playing". Read on connect and follows `USER_SETTINGS_UPDATE`. */
  showActivity: boolean;
  /**
   * Privacy › "Who can see your status" (Klang 0.0.28, R6): what each path of their
   * announcements carries (announce.ts). Like `showActivity`, read with the READY (or the RESUME)
   * and kept up to date by `USER_SETTINGS_UPDATE`, so announcing doesn't ask Postgres. Null until
   * then: a `USER_SETTINGS_UPDATE` that arrives while the READY is being built is newer than what
   * the READY read, so the READY only fills it if it's still null.
   */
  presenceAudience: PresenceAudience | null;
  /**
   * Events that arrived while the READY (or the RESUMED) was being prepared.
   *
   * The subscription is opened **before** reading the state, so nothing is lost on the
   * way; in exchange, events can arrive before the client has what it needs to interpret
   * them. They're kept here and go out in order right behind. Null means the session is
   * already up to date and dispatches directly.
   */
  pending: { event: GatewayEvent; payload: string }[] | null;
  /** What this connection has left to send (rate-limits.ts). */
  buckets: { frames: LocalBucket; presence: LocalBucket };
  /**
   * Its socket has closed (0.0.22). IDENTIFY and RESUME take several round trips, and a
   * close in the middle used to leave subscriptions and presence behind that nobody would
   * clean up: whatever is still running looks at this after each wait and undoes its part
   * (`teardown`).
   */
  closed: boolean;
  /** It's in the presence set (`addSession`): closing it has to take it out and announce it. */
  inPresence: boolean;
  /** It has sent IDENTIFY or RESUME: the deadline (`IDENTIFY_TIMEOUT_MS`) no longer applies. */
  handshakeStarted: boolean;
  /** Its buffer is already marked closed (`teardown`): once is enough. */
  bufferClosed: boolean;
}

const sessions = new Map<string, Session>();

/**
 * Whether the socket has closed. A function and not `session.closed` directly so the type
 * checker doesn't assume it can't have changed during an `await`.
 */
function isClosed(session: Session): boolean {
  return session.closed;
}

/**
 * Per person, on this instance: what their op 4 and op 13 searches have left
 * (rate-limits.ts), shared by all their connections here. It goes when the last one does.
 */
interface UserBuckets {
  readonly voice: LocalBucket;
  readonly memberSearch: LocalBucket;
  readonly memberPages: LocalBucket;
}
const userBuckets = new Map<string, UserBuckets>();

function bucketsOf(userId: bigint): UserBuckets {
  const key = userId.toString();
  let buckets = userBuckets.get(key);
  if (!buckets) {
    const now = Date.now();
    buckets = {
      voice: fullLocalBucket(VOICE, now),
      memberSearch: fullLocalBucket(MEMBER_SEARCH, now),
      memberPages: fullLocalBucket(MEMBER_PAGES, now),
    };
    userBuckets.set(key, buckets);
  }
  return buckets;
}

/**
 * Each person's op 4, one at a time (0.0.22): joining and leaving in a row can't overtake
 * each other, and they no longer go through the fanout queue, where one slow one held up
 * everyone's messages. The voice bucket keeps the chain short.
 */
const voiceChains = new Map<string, Promise<void>>();

/**
 * Local sessions by user, to write without asking anyone outside, and by guild, which is
 * where messages travel (gateway-core, subscriptions.ts).
 *
 * This instance subscribes **only** to the guilds it has connected: if who belongs to what
 * had to be checked on every event, the fanout would end up querying Postgres, which is
 * exactly what docs/03 forbids.
 */
const subscriptions = createSubscriptionRegistry({
  subscriber,
  onUnsubscribeError: logFailure('unsubscribe'),
});

function writeRaw(session: Session, payload: string): void {
  const socket = session.socket;
  if (!socket) return;

  // Backpressure: before writing, check what's already queued and not sent.
  if (socket.getBufferedAmount() > MAX_BACKPRESSURE_BYTES) {
    metrics.eventDropped();
    logger.warn({ sessionId: session.id }, 'socket saturated, closing it');
    closeWith(session, CloseCode.UNKNOWN_ERROR);
    return;
  }

  socket.send(payload, false, payload.length >= COMPRESSION_THRESHOLD_BYTES);
}

function send(session: Session, frame: unknown): void {
  writeRaw(session, JSON.stringify(frame));
}

function closeWith(session: Session, code: CloseCode): void {
  session.socket?.end(code, CLOSE_REASONS[code]);
}

/**
 * Sends one last frame and closes **on the next tick**.
 *
 * Closing right after writing discards what was written: the client got a bare 1006
 * instead of the INVALID_SESSION and its close code, and without that it can't know whether
 * it's worth retrying the resume or it has to identify from scratch.
 */
function sendThenClose(session: Session, frame: unknown, code: CloseCode): void {
  send(session, frame);
  setImmediate(() => {
    closeWith(session, code);
  });
}

/**
 * Numbers and writes to the socket, right away. Returns the frame as it went out, which has
 * to be mirrored in the RESUME buffer, or null if the session isn't ready yet.
 */
function dispatch(session: Session, event: GatewayEvent, payload: string): string | null {
  if (session.state.phase !== 'ready') return null;

  const next = nextSeq(session.state);
  session.state = next.state;

  const frame = dispatchFrame(event, payload, next.seq);
  writeRaw(session, frame);
  metrics.eventDispatched();
  return frame;
}

/**
 * Dispatches to a session and mirrors the frame in Valkey so another instance can resume it.
 * `replayable: false` mirrors only its `s` (the READY: gateway-core's `mirrorOf`).
 */
async function dispatchTo(
  session: Session,
  event: GatewayEvent,
  payload: string,
  replayable = true,
): Promise<void> {
  const frame = dispatch(session, event, payload);
  if (frame !== null) await bufferFrame(session.id, frame, replayable);
}

/**
 * The answer to one session (a member page, its real voice state) from outside the fanout
 * queue: written right away, or queued behind the READY if it's still being prepared, and
 * mirrored without awaiting. The `s` is assigned when writing and the mirror goes over the
 * same Valkey connection in that order, so it can't get mixed up with the fanout's.
 */
function deliver(session: Session, event: GatewayEvent, payload: string): void {
  if (isClosed(session)) return;
  if (session.pending) {
    session.pending.push({ event, payload });
    return;
  }
  const frame = dispatch(session, event, payload);
  if (frame !== null) bufferFrame(session.id, frame).catch(logFailure('mirror a frame'));
}

/**
 * To fan out to many sessions: all the sockets are written one after another and the mirror
 * is sent at the end, in one go (`bufferFrames`).
 *
 * Waiting for each session's mirror before moving on to the next was, with 500 connected,
 * 500 round trips to Valkey in a row: the last one to find out did so hundreds of
 * milliseconds late, and whatever came behind waited in the queue (measured in the phase 9
 * load test, infra/load). Order isn't lost: the `s` is assigned synchronously when writing,
 * and the mirror goes over a single connection.
 */
class Fanout {
  private readonly mirror: [string, string][] = [];

  send(session: Session, event: GatewayEvent, payload: string): void {
    const frame = dispatch(session, event, payload);
    if (frame !== null) this.mirror.push([session.id, frame]);
  }

  finish(): Promise<void> {
    return bufferFrames(this.mirror);
  }
}

/**
 * Subscribes the session to its user channel and to those of all its guilds.
 *
 * If the socket closes while the guilds are being read, nothing is tracked: the close has
 * already cleaned up (`teardown`) and whatever was added afterwards would stay subscribed
 * forever. The guilds are all tracked at once, with no wait in between, for the same reason.
 */
async function subscribeSession(session: Session): Promise<void> {
  const guildIds = await listenToUser(session);
  if (guildIds === null || isClosed(session)) return;
  await subscriptions.addGuilds(guildIds, session.id);
}

/**
 * The first half of `subscribeSession`: the person's channel and then, already listening to it,
 * the list of their guilds, which is returned for the second half (null if there's no user or
 * the socket is closed). In that order: joining a guild is told through the person's channel,
 * so one that isn't in the list yet arrives as an event and subscribes to it.
 */
async function listenToUser(session: Session): Promise<bigint[] | null> {
  const userId = session.userId;
  if (userId === null || session.closed) return null;
  await subscriptions.addUser(userId, session.id);
  return guildIdsOf(db, userId);
}

/** The connection's Better Auth session, for `gw:live` (presence.ts), if its ticket had one. */
function liveSessionOf(session: Session): LiveSession | null {
  return session.authSessionId === null
    ? null
    : { authSessionId: session.authSessionId, connectionId: session.id };
}

/**
 * Undoes what a session holds here: its subscriptions and, if it got that far, its
 * presence (and with it, the announcement if it was the last one, its game and its voice,
 * after the grace period). Idempotent: the close calls it, and so does an IDENTIFY or RESUME
 * that finds, after a wait, that its socket closed meanwhile.
 *
 * And its buffer is marked closed (`markClosed`), so that a later RESUME gets INVALID_SESSION
 * instead of a `RESUMED` without anything published from here on, which nobody is subscribed
 * to buffer any more (docs/03, "Buffer de RESUME"). Not when another connection took it over:
 * that one returns above, and the close of the old one doesn't get here (`close`).
 */
function teardown(session: Session): void {
  const userId = session.userId;
  if (userId === null) return;
  const sessionId = session.id;
  // Resumed by another connection on this instance (`onResume`): what's registered under
  // this id belongs to that one now.
  const owner = sessions.get(sessionId);
  if (owner !== undefined && owner !== session) return;

  if (!session.bufferClosed) {
    session.bufferClosed = true;
    markClosed(sessionId).catch(logFailure('mark a closed session'));
  }

  if (subscriptions.removeUser(userId, sessionId)) {
    userBuckets.delete(userId.toString());
    // Their last session here: whoever expires their custom status now is another gateway.
    forgetCustomStatus(userId);
  }
  subscriptions.releaseAllGuilds(sessionId);

  if (!session.inPresence) return;
  session.inPresence = false;
  // Presence is deleted when the person's **last** session drops, not when this one does:
  // with two tabs open, closing one doesn't disconnect.
  void removeSession(userId, sessionId, liveSessionOf(session))
    .then(async (wasLast) => {
      await forgetSessionOrder(userId, sessionId);
      if (wasLast) await announce(session, 'offline');
      // Others remain (a browser tab), but this one was seeing the game: it goes with it,
      // since the others can't know whether it's still open.
      else if (await clearActivity(userId, sessionId)) {
        const status = await publishedStatus(userId);
        if (status !== null) await announce(session, status);
      }
      // If they were in voice, they're removed after a grace period, unless they resume first.
      await onSessionClosed(userId, sessionId);
    })
    .catch(logFailure('clean up a closed session'));
}

/**
 * Redeems the ticket the API issued. Single use: it's deleted when read.
 *
 * It stores `user:session` (the Better Auth one). One with only the user (from before the
 * session was stored, months ago, and they live 30 s) comes back with a null session, which
 * `accountDenial` no longer lets in (0.0.22).
 */
async function redeemTicket(
  token: string,
): Promise<{ userId: bigint; authSessionId: string | null } | null> {
  const stored = await valkey.getdel(`gw:ticket:${token}`);
  if (stored === null) return null;
  const [userId = '', authSessionId] = stored.split(':');
  if (!/^\d{1,20}$/.test(userId)) return null;
  return { userId: BigInt(userId), authSessionId: authSessionId ?? null };
}

/**
 * Redeems the ticket, or null after closing the connection (an invalid ticket, 4004). Null
 * too if the socket closed meanwhile.
 */
async function redeem(
  session: Session,
  token: string,
  watch: Laps,
): Promise<{ userId: bigint; authSessionId: string | null } | null> {
  const ticket = await redeemTicket(token);
  watch.lap('ticket');
  if (isClosed(session)) return null;
  if (ticket === null) {
    closeWith(session, CloseCode.INVALID_TOKEN);
    return null;
  }
  return ticket;
}

/**
 * Whether the account can still come in (account-check.ts): true if so; if not, the
 * connection is closed with the reason and it's false.
 */
function admitted(session: Session, denial: CloseCode | null): boolean {
  if (denial === null) return true;
  logger.info({ sessionId: session.id, code: denial }, 'ticket refused');
  closeWith(session, denial);
  return false;
}

/**
 * The sessions cap (session-cap.ts): if this one goes over, the oldest ones are closed with
 * 4014 wherever they are, through the person's channel (`GATEWAY_SESSIONS_EVICTED`).
 */
async function enforceSessionCap(userId: bigint, sessionId: string): Promise<void> {
  const evicted = await admitSession(userId, sessionId);
  if (evicted.length === 0) return;
  logger.info({ userId: userId.toString(), evicted: evicted.length }, 'too many sessions');
  await valkey.publish(
    userChannel(userId),
    JSON.stringify({
      event: GatewayEvent.GATEWAY_SESSIONS_EVICTED,
      data: { sessionIds: evicted },
    }),
  );
}

/**
 * Announces this session's person with `status` (theirs, by default) to every path, by their
 * "Who can see your status" as this session knows it (announce.ts). The session follows the
 * setting like `showActivity`: read with the READY (or the RESUME) and kept up to date by
 * `USER_SETTINGS_UPDATE`, so announcing asks Postgres nothing about it.
 */
function announce(session: Session, status = session.status, toOwnTabs = false): Promise<void> {
  const userId = session.userId;
  if (userId === null) return Promise.resolve();
  return announcePresence(
    userId,
    status,
    session.presenceAudience ?? DEFAULT_PRESENCE_AUDIENCE,
    toOwnTabs,
  );
}

/**
 * Announces your presence again after your custom status changed (Klang 0.0.28): your other tabs
 * too, with your chosen status and your "Who can see your status", from a session of yours here.
 * Only a gateway where you have one gets here (the `USER_UPDATE` comes through your channel, and
 * the expiry timer goes with your sessions); without one there's nobody's setting to announce by.
 */
async function announceCustomStatus(userId: bigint): Promise<void> {
  const local = [...(subscriptions.sessionsOfUser(userId.toString()) ?? [])]
    .map((id) => sessions.get(id))
    .find((session) => session?.userId === userId && session.inPresence);
  if (local) await announce(local, local.status, true);
}

/** Releases, in order, whatever was queued while the session was catching up. */
async function flushPending(session: Session): Promise<void> {
  const pending = session.pending;
  if (!pending) return;

  // It's emptied in a loop, and the queue isn't closed until it's completely empty. Closing
  // it first and then dispatching what was stored looks equivalent and isn't: dispatching
  // costs a round trip to Valkey per event, and whatever arrived during those round trips
  // would be sent at once, overtaking what had been waiting longer.
  while (pending.length > 0) {
    const queued = pending.shift();
    if (queued) await dispatchTo(session, queued.event, queued.payload);
  }

  session.pending = null;
}

/**
 * An IDENTIFY or RESUME that failed halfway (Postgres or Valkey down for a moment): out with
 * 4000, so the client tries again, and the close cleans up whatever was left.
 */
function handshakeFailed(session: Session): (error: unknown) => void {
  return (error: unknown) => {
    logger.error({ err: error, sessionId: session.id }, 'failed to identify or resume');
    captureError(error, 'handshake');
    if (session.closed) teardown(session);
    else closeWith(session, CloseCode.UNKNOWN_ERROR);
  };
}

/**
 * After each wait of an IDENTIFY or RESUME: if the socket closed meanwhile, what was done so
 * far is undone and it stops there (true).
 */
function abandoned(session: Session): boolean {
  if (!session.closed) return false;
  teardown(session);
  return true;
}

async function onIdentify(session: Session, token: string): Promise<void> {
  // From the valid IDENTIFY to the READY written, by phase (docs/01, "Medir el READY").
  const watch = createStopwatch();
  const ticket = await redeem(session, token, watch);
  if (ticket === null) return;
  const { userId } = ticket;

  // First the subscription and then everything else, never the other way round.
  //
  // Building the READY takes a few milliseconds, and whatever changes in that gap is
  // published with nobody listening: the client would be left with an old snapshot and
  // without the event that fixes it, until reloading. By subscribing first, whatever
  // arrives during the preparation is queued and goes out behind the READY.
  //
  // The person's channel and the list of their guilds go **at the same time** as checking the
  // account (Klang 0.0.27): they were two round trips to Postgres in a row, ~15 ms each in
  // production. Nothing reaches the socket until the READY (what arrives waits in `pending`),
  // and the heartbeat doesn't touch presence until `addSession`; if the account can't come in,
  // the close undoes the subscription (`teardown`, which is why `userId` is set already).
  session.userId = userId;
  session.authSessionId = ticket.authSessionId;
  session.pending = [];
  const [denial, guildIds] = await Promise.all([
    accountDenial(userId, ticket.authSessionId),
    listenToUser(session),
  ]);
  watch.lap('account');
  if (abandoned(session) || !admitted(session, denial)) return;
  session.state = authenticated(session.state, userId, session.id);

  await Promise.all([
    subscriptions.addGuilds(guildIds ?? [], session.id),
    rememberOwner(session.id, userId),
  ]);
  if (abandoned(session)) return;
  watch.lap('subscribe');

  const ready = await buildReady(userId, session.id, watch);
  if (abandoned(session)) return;
  if (!ready) {
    closeWith(session, CloseCode.INVALID_TOKEN);
    return;
  }

  session.status = ready.user.status;
  session.showActivity = ready.settings.showActivity;
  session.presenceAudience ??= ready.settings.presenceAudience;
  const customStatus = ready.user.customStatus ?? null;
  watchCustomStatus(userId, customStatus);
  await enterPresence(session, userId, customStatus);
  if (abandoned(session)) return;
  watch.lap('session');
  const payload = serializePayload(ready);
  watch.lap('serialize');
  // Not replayable: the buffer only keeps its `s` (gateway-core's `mirrorOf`). Like
  // `dispatchTo`, with the time taken once it's written and before the mirror.
  const frame = dispatch(session, GatewayEvent.READY, payload);
  watch.lap('write');
  if (frame !== null) {
    metrics.readyObserved(watch.finish());
    await bufferFrame(session.id, frame, false);
  }
  await flushPending(session);
  // Closed meanwhile: its close has already announced it offline, and this would undo it.
  if (isClosed(session)) return;
  await announce(session);

  logger.info({ sessionId: session.id, userId: userId.toString() }, 'session ready');
}

/**
 * Puts the session in the presence set and applies the sessions cap: in one round trip to
 * Valkey (Klang 0.0.27), not one after the other. Both go over the same connection, in this
 * order, so the cap already counts this session. `extra` goes in the same trip (a RESUME
 * renews its buffer).
 */
async function enterPresence(
  session: Session,
  userId: bigint,
  customStatus: CustomStatus | null,
  extra?: Promise<unknown>,
): Promise<void> {
  const presence = addSession(
    userId,
    session.id,
    session.status,
    customStatus,
    liveSessionOf(session),
  ).then(() => {
    session.inPresence = true;
  });
  await Promise.all([presence, enforceSessionCap(userId, session.id), extra]);
}

function rejectResume(session: Session): void {
  sendThenClose(session, invalidSession(false), CloseCode.SESSION_EXPIRED);
}

async function onResume(
  session: Session,
  token: string,
  sessionId: string,
  seq: number,
): Promise<void> {
  // From the valid RESUME to the RESUMED written, the replay included (docs/01).
  const watch = createStopwatch();
  const ticket = await redeem(session, token, watch);
  if (ticket === null) return;
  const { userId } = ticket;
  session.authSessionId = ticket.authSessionId;

  // Whoever resumes has to be the owner: knowing someone else's sessionId isn't enough. First,
  // from Valkey (under a millisecond); the account goes below, with the guilds (Klang 0.0.30).
  const owner = await ownerOf(sessionId);
  watch.lap('owner');
  if (isClosed(session)) return;
  if (owner === null || owner !== userId) {
    rejectResume(session);
    return;
  }

  // The session moves to this connection keeping its numbering, which is exactly what
  // prevents the client from getting twice what it already had.
  sessions.delete(session.id);
  session.id = sessionId;
  session.userId = userId;
  // The previous connection may still be here: after a network drop or a closed laptop, the
  // sweep doesn't give it up for dead until a heartbeat and a half have passed. It's closed
  // now, and its close doesn't touch the session, which now belongs to this connection (see
  // `close`). Without this, when it dropped it took the resumed session with it: no
  // subscriptions, no heartbeats, and the client reconnecting all over again.
  const previous = sessions.get(sessionId);
  sessions.set(sessionId, session);
  if (previous && previous !== session) {
    // Whatever it still had running stops: the session is this connection's now.
    previous.closed = true;
    const oldSocket = previous.socket;
    previous.socket = null;
    oldSocket?.end(CloseCode.UNKNOWN_ERROR, CLOSE_REASONS[CloseCode.UNKNOWN_ERROR]);
  }

  const socketData = session.socket?.getUserData();
  if (socketData) socketData.sessionId = sessionId;

  // Same as in the READY: subscribe before reading the buffer, or whatever is published
  // between the read and the subscription reaches nobody and disappears.
  //
  // The connection is new and doesn't know which status the person had chosen: without
  // this, whoever was invisible showed as "online" when resuming after a drop. Nor whether
  // they show their game. Read with the list of guilds, already listening to the person's
  // channel (Klang 0.0.27: it was a round trip of its own, after the replay).
  //
  // And whether the account can still come in (account-check.ts), in that same round trip to
  // Postgres (Klang 0.0.30: it was one more before, ~16 ms in production). Nothing reaches the
  // socket until it says yes: what arrives meanwhile waits in `pending`, the buffer is read
  // after, and if it says no the close undoes the subscription (`teardown`), like an IDENTIFY.
  session.pending = [];
  await subscriptions.addUser(userId, sessionId);
  if (abandoned(session)) return;
  const [denial, guildIds, preferences] = await Promise.all([
    accountDenial(userId, ticket.authSessionId),
    guildIdsOf(db, userId),
    preferencesOf(userId),
  ]);
  watch.lap('account');
  if (abandoned(session) || !admitted(session, denial)) return;
  session.status = preferences.status;
  session.showActivity = preferences.showActivity;
  watchCustomStatus(userId, preferences.customStatus);
  session.presenceAudience ??= preferences.presenceAudience;
  await subscriptions.addGuilds(guildIds, sessionId);
  watch.lap('subscribe');
  if (abandoned(session)) return;

  const buffered = await readResumeBuffer(sessionId, seq);
  watch.lap('buffer');
  if (abandoned(session)) return;
  if (!buffered) {
    rejectResume(session);
    return;
  }

  session.state = resumed(userId, sessionId, buffered.lastSeq);
  for (const frame of buffered.frames) writeRaw(session, frame);
  watch.lap('replay');

  await enterPresence(session, userId, preferences.customStatus, touchBuffer(sessionId));
  if (abandoned(session)) return;
  watch.lap('session');

  const resumedFrame = dispatch(
    session,
    GatewayEvent.RESUMED,
    serializePayload({ replayed: buffered.frames.length }),
  );
  watch.lap('write');
  if (resumedFrame !== null) {
    metrics.resumeObserved(watch.finish());
    await bufferFrame(session.id, resumedFrame);
  }
  await flushPending(session);
  if (isClosed(session)) return;
  await announce(session);

  logger.info(
    { sessionId, userId: userId.toString(), replayed: buffered.frames.length },
    'session resumed',
  );
}

/**
 * Sets or clears the game others see, according to what this connection has said and the
 * person's privacy. The server decides: with "Show what you’re playing" off, the hash doesn't
 * keep it, so it doesn't show in any announcement, `READY` or member page, whatever the
 * client sends. Returns whether anything changed.
 */
async function publishActivity(session: Session): Promise<boolean> {
  const userId = session.userId;
  if (userId === null) return false;
  if (session.activity && session.showActivity) {
    return setActivity(
      userId,
      session.id,
      publicActivity(session.activity, Date.now(), session.cover),
    );
  }
  return clearActivity(userId, session.id);
}

/**
 * Op 3: the chosen status, the game or both, and a single announcement.
 *
 * The status is stored first in Postgres, which is what survives closing the app (the next
 * READY comes from there), and then announced. Their other tabs get it
 * through their channel, and with that their sessions here catch up too (`fanout`). The
 * game is presence: only Valkey.
 */
async function onPresence(session: Session, change: ClientPresenceUpdate): Promise<void> {
  const userId = session.userId;
  if (userId === null) return;

  if (change.status !== undefined) {
    await db
      .update(schema.users)
      .set({ status: change.status, updatedAt: new Date() })
      .where(eq(schema.users.id, userId));
    session.status = change.status;
    await refreshPresence(userId, change.status);
  }

  let gameChanged = false;
  let ended: { readonly game: ClientActivity; readonly cover: string | null } | null = null;
  if (change.activity !== undefined) {
    const before = session.activity;
    // The game session that ends, with the cover it had, before overwriting them (recent-games.ts).
    const game = endedGame(before, change.activity, Date.now());
    if (game) ended = { game, cover: session.cover };
    // The cover is only looked up if the game changes: the desktop repeats the same one on reconnect.
    if (change.activity === null) session.cover = null;
    else if (before?.gameId !== change.activity.gameId || before.name !== change.activity.name) {
      session.cover = await coverOf(userId, change.activity);
    }
    session.activity = change.activity;
    gameChanged = await publishActivity(session);
  }

  if (change.status !== undefined || gameChanged) {
    await announce(session, session.status, change.status !== undefined);
  }
  // After the announcement and without awaiting it: the history doesn't hold back presence.
  if (ended) recordEndedGame(userId, ended.game, ended.cover);
}

/**
 * "Show what you’re playing" has changed (in any tab): the connection that has a game open
 * publishes or withdraws it right away, without waiting for the client to send it again.
 */
async function onPrivacyChange(session: Session, show: boolean): Promise<void> {
  if (session.showActivity === show) return;
  session.showActivity = show;
  if (session.userId === null || session.activity === null) return;
  if (await publishActivity(session)) await announce(session);
}

/** The payload of `SESSIONS_UPDATE`, which says nothing but that the list changed. */
const EMPTY_PAYLOAD = serializePayload({});

/**
 * Fanout. **One** message arrives per channel and N writes come out of it: the payload is
 * serialized only once and between sessions only the envelope changes, which carries each
 * one's `s`. None of this queries Postgres.
 */
/**
 * Events are processed **one at a time** (gateway-core, serial-queue.ts): two arriving back
 * to back can't overtake each other and go out with the `s` out of order.
 *
 * Nothing a client can ask for goes in here (0.0.22): `REQUEST_MEMBERS` and op 4 wait for
 * Postgres, and one connection asking for them in a loop held up the whole instance. Only
 * events and the views rebuilt after an invalidation, which the API publishes.
 */
const queue = createSerialQueue();

subscriber.on('message', (channel: string, raw: string) => {
  if (channel === PERMISSIONS_INVALIDATION_CHANNEL || channel === COVERS_CHANNEL) return;

  queue.run(
    () => fanout(channel, raw),
    (error: unknown) => {
      logger.error({ err: error, channel }, 'failed to fan out an event');
      captureError(error, 'fanout');
    },
  );
});

/**
 * Fanout. **One** message arrives per channel and N writes come out of it: the payload is
 * serialized only once and between sessions only the envelope changes, which carries each
 * one's `s`.
 */
async function fanout(channel: string, raw: string): Promise<void> {
  const startedAt = Date.now();
  if (channel === PLATFORM_BROADCAST_CHANNEL) {
    broadcast(raw);
    metrics.fanoutObserved(Date.now() - startedAt);
    return;
  }

  const isGuild = channel.startsWith('guild:');
  const local = isGuild
    ? subscriptions.sessionsOfGuild(channel.slice('guild:'.length))
    : subscriptions.sessionsOfUser(channel.slice('user:'.length));
  if (!local || local.size === 0) return;

  const parsed = parsePublishedEvent(raw);
  if (parsed === null) {
    logger.warn({ channel }, 'unreadable event on the channel');
    return;
  }

  const payload = serializePayload(parsed.data);
  // What goes through a person's channel is for them, and doesn't go through the channel
  // filter (docs/03, implementation rules): it's what tells them they've joined a group
  // or left it, right when their permissions in it change. On leaving they're no longer a
  // member, the filter gave them 0 and the `CHANNEL_DELETE` didn't arrive (with a cold cache;
  // with a warm one, it did: that's why it was "sometimes"). None of the ones going that way
  // depend on the filter: notifications are only created for whoever sees the channel
  // (notificaciones.ts) and the rest don't carry a channel.
  //
  // An event whose payload carries no channel but is about one (a voice leave, with
  // `channelId: null`) says which in the envelope, `visibleIn`, which doesn't reach the client.
  // And it goes **first** when there is one: a thread's events (docs/03, threads) carry the
  // thread as `channelId` and its channel as `visibleIn`, so whoever sees the channel gets them
  // and the permissions cached are the channel's. The gateway needs to know nothing of threads
  // (gateway-core, envelope.ts).
  const scope = eventScopeOf(channel, parsed);
  // Your own voice state reaches you even if you no longer see that channel: it's how your
  // other tabs (and this one) learn you were taken out of it for losing access (0.0.22).
  const voiceOf =
    parsed.event === GatewayEvent.VOICE_STATE_UPDATE
      ? (parsed.data as { userId?: unknown }).userId
      : undefined;

  const recipients = [...local].flatMap((sessionId) => {
    const session = sessions.get(sessionId);
    return session ? [session] : [];
  });

  // Phase 4's filter: without VIEW_CHANNEL **nothing** from that channel arrives. It goes
  // here, before writing to the socket, and not in the client: a private channel whose
  // content reaches the browser and is hidden with CSS isn't private.
  //
  // Everyone's permissions are requested at once (`whoCanView`): they almost always come
  // from the in-memory cache, but not right after an invalidation, and in a server with 500
  // connected resolving them one by one against Postgres delayed that message by more than a
  // second. Whatever is missing is resolved for everyone in one batch.
  //
  // The notices of the shared stats dashboards aren't about a channel: they only reach
  // whoever has `VIEW_GUILD_INSIGHTS` in the server (docs/03, stats).
  // The raid alert one, only whoever has `MANAGE_GUILD`, who's the one who can resume joins
  // (docs/03, raid protection).
  const serverFilter = !isGuild
    ? null
    : parsed.event === GatewayEvent.STATS_DASHBOARDS_UPDATE
      ? permissions.canViewStats
      : parsed.event === GatewayEvent.GUILD_RAID_ALERT
        ? permissions.managesServer
        : null;
  const noticeGuild = serverFilter ? channel.slice('guild:'.length) : null;
  const visible =
    serverFilter !== null && noticeGuild !== null && /^\d+$/.test(noticeGuild)
      ? await Promise.all(
          recipients.map((session) =>
            session.userId === null
              ? Promise.resolve(false)
              : serverFilter(session.userId, BigInt(noticeGuild)),
          ),
        )
      : scope
        ? await visibleInChannel(recipients, scope)
        : null;

  // From here to the end nothing is awaited: all the sockets in a row, and the mirror in the
  // RESUME buffer, in one go, at the end.
  const batch = new Fanout();
  // A session of the person whose "Who can see your status" has just changed, to announce them
  // again with it (R6). One per instance, not one per tab: they'd all say the same.
  let audienceChanged: Session | null = null;

  for (const [index, session] of recipients.entries()) {
    const own = voiceOf !== undefined && session.userId?.toString() === voiceOf;
    if (visible && !visible[index] && !own) continue;
    const sessionId = session.id;

    // A deleted account, or one with deletion requested (phase 9): its sessions no longer
    // exist in the API, so it's simply closed. The event isn't sent: the code says it.
    if (parsed.event === GatewayEvent.ACCOUNT_DELETED) {
      closeWith(session, CloseCode.ACCOUNT_DELETED);
      continue;
    }

    // Signed-out sessions (the password, Settings › Security): out with those sessions'
    // connections. It isn't sent: the ones that remain get `SESSIONS_UPDATE` instead, so an
    // open Settings › Security fetches its list again (0.0.23). Without ids (only that the list
    // changed): theirs is fetched with the session.
    if (parsed.event === GatewayEvent.SESSIONS_REVOKED) {
      const revoked = sessionsRevokedPayloadSchema.safeParse(parsed.data);
      if (!revoked.success) continue;
      if (isSessionRevoked(revoked.data, session.authSessionId)) {
        closeWith(session, CloseCode.SESSION_REVOKED);
      } else if (session.pending) {
        session.pending.push({ event: GatewayEvent.SESSIONS_UPDATE, payload: EMPTY_PAYLOAD });
      } else {
        batch.send(session, GatewayEvent.SESSIONS_UPDATE, EMPTY_PAYLOAD);
      }
      continue;
    }

    // The person went over the sessions cap and these are the oldest (session-cap.ts): out,
    // with a code after which the client doesn't reconnect by itself. Not sent either.
    if (parsed.event === GatewayEvent.GATEWAY_SESSIONS_EVICTED) {
      const evicted = gatewaySessionsEvictedPayloadSchema.safeParse(parsed.data);
      if (evicted.success && evicted.data.sessionIds.includes(sessionId)) {
        closeWith(session, CloseCode.TOO_MANY_SESSIONS);
      }
      continue;
    }

    // They've changed status in another tab (the chosen one arrives through their channel):
    // this session announces itself with it from now on, or its next heartbeat would put
    // back the previous one. Only if it's **theirs**: their friends' also arrive through their
    // channel, and taking someone else's would change their status without them choosing it.
    if (!isGuild && parsed.event === GatewayEvent.PRESENCE_UPDATE) {
      const { userId: from, status } = parsed.data as { userId?: unknown; status?: unknown };
      const parsedStatus = userStatusSchema.safeParse(status);
      if (parsedStatus.success && session.userId !== null && from === session.userId.toString()) {
        session.status = parsedStatus.data;
      }
    }

    // Your custom status (Klang 0.0.28) arrives with your `USER_UPDATE`: the hash takes it and,
    // if it changed, it's announced (once, of all your sessions: custom-status.ts).
    if (
      !isGuild &&
      parsed.event === GatewayEvent.USER_UPDATE &&
      session.userId !== null &&
      (parsed.data as { id?: unknown }).id === session.userId.toString()
    ) {
      void onOwnUserUpdate(session.userId, parsed.data, announceCustomStatus).catch(
        logFailure('announce a custom status'),
      );
    }

    // The game's privacy has changed: the fanout follows it from now on, not the client.
    if (!isGuild && parsed.event === GatewayEvent.USER_SETTINGS_UPDATE) {
      const { showActivity, presenceAudience } = parsed.data as {
        showActivity?: unknown;
        presenceAudience?: unknown;
      };
      if (typeof showActivity === 'boolean') {
        void onPrivacyChange(session, showActivity).catch((error: unknown) => {
          logger.error({ err: error }, 'failed to publish the game after a privacy change');
        });
      }
      // And who sees their status (Klang 0.0.28, R6): every session follows it, and the presence
      // is announced again to every path, once per instance (below).
      const audience = presenceAudienceSchema.safeParse(presenceAudience);
      if (audience.success && session.presenceAudience !== audience.data) {
        const known = session.presenceAudience !== null;
        session.presenceAudience = audience.data;
        // One still preparing its READY announces itself when it's done, with this one.
        if (known && session.pending === null && session.inPresence) audienceChanged ??= session;
      }
    }

    if (session.pending) session.pending.push({ event: parsed.event, payload });
    else batch.send(session, parsed.event, payload);

    // A new DM, group or server opens a new guild, and nobody was subscribed to it.
    if (
      (parsed.event === GatewayEvent.CHANNEL_CREATE ||
        parsed.event === GatewayEvent.GUILD_CREATE) &&
      session.userId !== null
    ) {
      subscribeSession(session).catch(logFailure('subscribe to a new guild'));
    }

    // A sanction that prevents using the app (phase 6): first they're told why and then
    // the connection is closed, with a code after which the client doesn't reconnect.
    // Coming back in is no longer possible: the API won't give them a ticket.
    if (parsed.event === GatewayEvent.SANCTION_APPLIED && blocksAccessNow(parsed.data)) {
      closeWith(session, CloseCode.ACCOUNT_SANCTIONED);
      continue;
    }

    // And when leaving, being kicked or the server being deleted, listening stops right
    // away. The first ones arrive through the person's channel; the last, through the server's.
    if (parsed.event === GatewayEvent.GUILD_DELETE) {
      const { id } = parsed.data as { id?: unknown };
      if (typeof id === 'string') subscriptions.releaseGuild(sessionId, id);
    }

    // Same when leaving a group (or being removed), which arrives through their channel. A
    // closed DM (`closed`) doesn't: they're still inside, and the message that reopens it
    // travels through the guild's right behind its `CHANNEL_CREATE` (docs/03, closing a DM).
    if (!isGuild && parsed.event === GatewayEvent.CHANNEL_DELETE) {
      const removal = channelDeletePayloadSchema.safeParse(parsed.data);
      if (removal.success && removal.data.closed !== true) {
        subscriptions.releaseGuild(sessionId, removal.data.guildId);
      }
    }
  }

  metrics.fanoutObserved(Date.now() - startedAt);
  // After the event has gone out, and without awaiting it: the announcement reads Postgres.
  if (audienceChanged) {
    announce(audienceChanged).catch(logFailure('announce after a change of who sees the status'));
  }
  // The RESUME mirror, without awaiting it: the next event has no reason to wait for
  // Valkey. Order is kept the same, because everything goes over the same connection and in
  // the order requested, and the `s` was already assigned when writing to each socket.
  batch.finish().catch((error: unknown) => {
    logger.error({ err: error, channel }, 'failed to store the RESUME buffer');
    captureError(error, 'fanout');
  });
}

/**
 * What goes to **every** ready session (docs/03, `platform:broadcast`): only the global
 * banners, which only the API publishes and the client can't trigger. The gateway keeps the
 * list for its READYs and hands it out serialized once. Anything else on the channel is
 * ignored.
 */
function broadcast(raw: string): void {
  let parsed: { event?: unknown; data?: unknown };
  try {
    parsed = JSON.parse(raw) as { event?: unknown; data?: unknown };
  } catch {
    logger.warn('unreadable event on the broadcast channel');
    return;
  }
  if (parsed.event !== GatewayEvent.PLATFORM_BANNERS_UPDATE || !receiveBanners(parsed.data)) return;
  const payload = serializePayload(parsed.data);
  const batch = new Fanout();
  for (const session of sessions.values()) {
    if (session.userId === null) continue;
    if (session.pending)
      session.pending.push({ event: GatewayEvent.PLATFORM_BANNERS_UPDATE, payload });
    else batch.send(session, GatewayEvent.PLATFORM_BANNERS_UPDATE, payload);
  }
  batch.finish().catch((error: unknown) => {
    logger.error({ err: error }, 'failed to store the RESUME buffer');
    captureError(error, 'fanout');
  });
}

/**
 * Which of the recipients see the event's channel, in the same order. A session without a
 * user (not identified yet) isn't filtered here: it gets nothing until the READY.
 */
async function visibleInChannel(
  recipients: readonly Session[],
  scope: EventScope,
): Promise<boolean[]> {
  const users = recipients.flatMap((session) => (session.userId === null ? [] : [session.userId]));
  const canView = await permissions.whoCanView(users, scope.guildId, scope.channelId);
  return recipients.map((session) =>
    session.userId === null ? true : (canView.get(session.userId) ?? false),
  );
}

/** Whether a sanction notice is one of those that prevent using the app right now. */
function blocksAccessNow(data: unknown): boolean {
  const { type, expiresAt } = data as { type?: unknown; expiresAt?: unknown };
  if (type === 'ban') return true;
  return (
    type === 'suspension' && typeof expiresAt === 'string' && Date.parse(expiresAt) > Date.now()
  );
}

/**
 * Answers `REQUEST_MEMBERS` only to whoever asked.
 *
 * **Outside** the fanout queue (0.0.22): reading the page waits for Postgres, and with it in
 * the queue a client asking for searches in a big server held up every message, typing and
 * READY of the instance behind it, with the queue growing without limit. Only the write
 * goes in order with the rest (`deliver`), and the query has its own limits: the person's
 * search bucket and the ceiling of queries at once (members.ts).
 */
function onRequestMembers(session: Session, request: RequestMembersPayload): void {
  const userId = session.userId;
  if (userId === null) return;
  // Every op 13 spends a bucket: a search, the search one; a page, the looser pages one, and
  // so do who is online and some people by id (0.0.32), which read by the primary key like a
  // page. Over it, it isn't answered: the client gives up after a second.
  const buckets = bucketsOf(userId);
  const allowed =
    request.query === undefined
      ? consumeLocal(buckets.memberPages, MEMBER_PAGES, Date.now())
      : consumeLocal(buckets.memberSearch, MEMBER_SEARCH, Date.now());
  if (!allowed) return;

  withMemberSlot(userId.toString(), () =>
    session.closed ? Promise.resolve(null) : memberPage(userId, request),
  )
    .then((page) => {
      // Whoever isn't a member gets no answer at all: not even that they aren't one.
      if (!page) return;
      deliver(session, GatewayEvent.GUILD_MEMBERS_CHUNK, serializePayload(page));
    })
    .catch((error: unknown) => {
      logger.error({ err: error, guildId: request.guildId }, 'failed to request members');
      captureError(error, 'members');
    });
}

/**
 * Joining, leaving or muting oneself in voice (op 4).
 *
 * What's accepted goes out through the server's channel like any event, and also reaches
 * whoever asked for it. What's rejected (no permission, channel full, over the voice bucket)
 * isn't told to anyone else: only that session gets its real state back, so the client undoes
 * what it had drawn. The reason is given by the API when asking for the token.
 *
 * Each person's, one after another (`voiceChains`), and outside the fanout queue (0.0.22):
 * the same as with `REQUEST_MEMBERS`, it waits for Postgres, Valkey and LiveKit.
 */
function onVoiceState(session: Session, request: ClientVoiceStateUpdate): void {
  const userId = session.userId;
  if (userId === null) return;
  const key = userId.toString();
  const allowed = consumeLocal(bucketsOf(userId).voice, VOICE, Date.now());

  const tellRealState = (state: VoiceState | null): void => {
    const actual = state ?? {
      guildId: request.guildId,
      channelId: null,
      userId: key,
      sessionId: session.id,
    };
    deliver(session, GatewayEvent.VOICE_STATE_UPDATE, serializePayload(actual));
  };

  const next = (voiceChains.get(key) ?? Promise.resolve())
    .then(async () => {
      if (session.closed) return;
      if (!allowed) {
        tellRealState(await voiceStateOf(userId));
        return;
      }
      const { accepted, state } = await changeVoiceState(userId, session.id, request);
      if (!accepted) tellRealState(state);
    })
    .catch((error: unknown) => {
      logger.error({ err: error, guildId: request.guildId }, 'failed to change the voice state');
      captureError(error, 'voice');
    });
  voiceChains.set(key, next);
  void next.then(() => {
    if (voiceChains.get(key) === next) voiceChains.delete(key);
  });
}

/**
 * Server views pending a rebuild, gathered for a moment (gateway-core, views.ts): changes
 * arrive in bursts and the view is rebuilt only once. The rebuild goes through the same
 * queue as the events.
 */
const viewChanged = createViewScheduler({
  isWatched: subscriptions.hasGuild,
  rebuild: (guildId, who) => {
    queue.run(
      () => rebuildViews(guildId, who),
      (error: unknown) => {
        logger.error({ err: error, guildId }, 'failed to rebuild a server view');
        captureError(error, 'views');
      },
    );
  },
});

/**
 * Sends each connected session its fresh view of the server, as `GUILD_CREATE`.
 *
 * What's the same for everyone —channels, roles, overwrites— is fetched once, and each
 * person's permissions are computed in memory (`memberViewsOf`). Whoever turns out to no
 * longer be a member gets a `GUILD_DELETE` and stops being subscribed.
 */
async function rebuildViews(guildId: string, who: ViewTargets): Promise<void> {
  const local = [...(subscriptions.sessionsOfGuild(guildId) ?? [])].flatMap((sessionId) => {
    const session = sessions.get(sessionId);
    const userId = session?.userId;
    if (!session || userId == null) return [];
    if (who !== 'all' && !who.has(userId.toString())) return [];
    return [{ session, userId }];
  });
  if (local.length === 0) return;

  const userIds = [...new Set(local.map(({ userId }) => userId))];
  // Null for DMs and groups: they're invalidated too (when blocking, for example), but they
  // have no server view to rebuild: their shape is different and arrives through CHANNEL_UPDATE.
  const rebuilt = await memberViewsOf(db, guildId, userIds, timeouts);
  if (!rebuilt) return;

  // As in `fanout`: this goes through the same queue as messages, and waiting for each
  // session's mirror in a row delayed whoever arrived behind.
  const batch = new Fanout();
  for (const { session, userId } of local) {
    const view = rebuilt.views.get(userId) ?? null;

    if (view) {
      batch.send(session, GatewayEvent.GUILD_CREATE, serializePayload(view));
    } else {
      batch.send(session, GatewayEvent.GUILD_DELETE, serializePayload({ id: guildId }));
      subscriptions.releaseGuild(session.id, guildId);
    }
  }
  await batch.finish();
}

// `/metrics` is no longer here: it goes on its own port (below), away from the public one
// (docs/09). `/health` is, because it's what the hosting platform checks when deploying and it
// says nothing.
const app = App()
  .get('/health', (res) => {
    res.writeHeader('content-type', 'application/json').end('{"status":"ok"}');
  })
  .ws<SocketData>('/*', {
    compression: DEDICATED_COMPRESSOR_3KB,
    maxPayloadLength: 64 * 1024,
    maxBackpressure: MAX_BACKPRESSURE_BYTES,
    // We control the heartbeat: uWS knows nothing about our protocol.
    idleTimeout: 0,

    /**
     * Before opening the socket, the per-IP connection limit (docs/01: 10 every 5 min).
     * Checking it costs a round trip to Valkey, so the answer is asynchronous: uWS forces
     * reading the headers now (afterwards they no longer exist), noticing whether the client
     * leaves in the meantime and answering inside a `cork`.
     *
     * This path needs uWebSockets.js 20.69 or later. Until then, `cork` didn't notice the
     * socket had become a WebSocket if `upgrade` left it at the same memory address (the
     * usual case on Linux), and ran the close of an HTTP response on top of it, reading
     * memory that already belonged to the WebSocket: depending on what was there, it closed
     * the connection right after the HELLO, with no code (1006). Fixed in uWS 20.79.0
     * (uNetworking/uWebSockets#1929). The test that no connection drops right after
     * opening, in the rate limit tests (rate-limits.test.ts), guards it.
     */
    upgrade: (res, req, context) => {
      const key = req.getHeader('sec-websocket-key');
      const protocol = req.getHeader('sec-websocket-protocol');
      const extensions = req.getHeader('sec-websocket-extensions');
      // The real IP (docs/09): the trusted hops and, behind Cloudflare, its
      // `CF-Connecting-IP` only if whoever arrives really is Cloudflare.
      const forwardedFor = req.getHeader('x-forwarded-for');
      const cfConnectingIp = req.getHeader('cf-connecting-ip');
      const ip = realIp(
        {
          forwardedFor: forwardedFor === '' ? undefined : forwardedFor,
          remote: Buffer.from(res.getRemoteAddressAsText()).toString(),
          cfConnectingIp: cfConnectingIp === '' ? undefined : cfConnectingIp,
        },
        { hops: env.TRUST_PROXY_HOPS, behindCloudflare: env.BEHIND_CLOUDFLARE },
      );

      let aborted = false;
      res.onAborted(() => {
        aborted = true;
      });

      void connectRetryAfter(ip)
        .then((retryAfter) => {
          if (aborted) return;
          res.cork(() => {
            if (retryAfter > 0) {
              metrics.connectionRejected();
              res
                .writeStatus('429 Too Many Requests')
                .writeHeader('retry-after', String(retryAfter))
                .end();
              return;
            }
            res.upgrade<SocketData>(
              { sessionId: randomUUID() },
              key,
              protocol,
              extensions,
              context,
            );
          });
        })
        // What's inside runs outside any uWS handler: if something threw, it would be an
        // unhandled rejection, and in Node that brings down the process with everyone inside.
        .catch((error: unknown) => {
          logger.error({ err: error }, 'failed to open a connection');
          captureError(error, 'upgrade');
        });
    },

    open: (socket) => {
      const { sessionId } = socket.getUserData();
      const session: Session = {
        id: sessionId,
        socket,
        state: initialState(sessionId),
        userId: null,
        authSessionId: null,
        lastHeartbeat: Date.now(),
        status: 'online',
        activity: null,
        cover: null,
        presenceQueue: Promise.resolve(),
        showActivity: true,
        presenceAudience: null,
        pending: null,
        buckets: {
          frames: fullLocalBucket(FRAMES, Date.now()),
          presence: fullLocalBucket(PRESENCE, Date.now()),
        },
        closed: false,
        inPresence: false,
        handshakeStarted: false,
        bufferClosed: false,
      };

      sessions.set(sessionId, session);
      metrics.connectionOpened();
      send(session, hello(sessionId));

      // Without IDENTIFY or RESUME in time, out (0.0.22). Until then an unidentified
      // connection lived as long as it heartbeated, holding memory and a socket for nothing.
      setTimeout(() => {
        if (!session.closed && !session.handshakeStarted) {
          logger.info({ sessionId: session.id }, 'no identify in time, closing');
          closeWith(session, CloseCode.IDENTIFY_TIMEOUT);
        }
      }, IDENTIFY_TIMEOUT_MS).unref();
    },

    message: (socket, message) => {
      const session = sessions.get(socket.getUserData().sessionId);
      if (!session) return;

      // Frame budget per connection (docs/03, limits): whoever goes over leaves with 4008
      // and reconnects with a long backoff, instead of making the gateway work.
      const now = Date.now();
      if (!consumeLocal(session.buckets.frames, FRAMES, now)) {
        logger.warn({ sessionId: session.id }, 'too many frames, closing');
        closeWith(session, CloseCode.RATE_LIMITED);
        return;
      }

      const transition = receive(session.state, Buffer.from(message).toString('utf8'));
      session.state = transition.state;

      const changesPresence = transition.actions.some((a) => a.type === 'presence');
      if (changesPresence && !consumeLocal(session.buckets.presence, PRESENCE, now)) {
        logger.warn({ sessionId: session.id }, 'too many status changes, closing');
        closeWith(session, CloseCode.RATE_LIMITED);
        return;
      }

      for (const action of transition.actions) {
        switch (action.type) {
          case 'heartbeat':
            session.lastHeartbeat = Date.now();
            send(session, heartbeatAck());
            // Only once it's in the presence set: during an IDENTIFY the user is known before
            // the account is checked (`onIdentify`), and a refused one must not show online.
            if (session.userId !== null && session.inPresence) {
              refreshPresence(session.userId, session.status, liveSessionOf(session)).catch(
                logFailure('heartbeat'),
              );
              touchBuffer(session.id).catch(logFailure('heartbeat'));
            }
            break;
          case 'send':
            send(session, action.frame);
            break;
          case 'close':
            closeWith(session, action.code);
            break;
          case 'identify':
            session.handshakeStarted = true;
            onIdentify(session, action.token).catch(handshakeFailed(session));
            break;
          case 'resume':
            session.handshakeStarted = true;
            onResume(session, action.token, action.sessionId, action.seq).catch(
              handshakeFailed(session),
            );
            break;
          case 'presence':
            session.presenceQueue = session.presenceQueue
              .then(() => onPresence(session, action.presence))
              .catch((error: unknown) => {
                logger.error({ err: error, sessionId: session.id }, 'failed to change presence');
              });
            break;
          case 'voiceState':
            onVoiceState(session, action.voice);
            break;
          case 'requestMembers':
            onRequestMembers(session, action.request);
            break;
        }
      }
    },

    close: (socket) => {
      const { sessionId } = socket.getUserData();
      const session = sessions.get(sessionId);
      metrics.connectionClosed();
      // The session has already been resumed on another connection (`onResume`): this was
      // the old one, and what has to be cleaned up belongs to the new one.
      if (session?.socket !== socket) return;

      session.socket = null;
      session.closed = true;
      sessions.delete(sessionId);

      if (session.userId !== null) {
        // The game session it was seeing ends with the connection (if it reconnects and the
        // desktop repeats the game, next time it lands on the same row).
        const game = endedGame(session.activity, undefined, Date.now());
        if (game) recordEndedGame(session.userId, game, session.cover);
      }
      // Its subscriptions and its presence, and its buffer is marked closed. If an IDENTIFY or
      // RESUME is still halfway, it undoes whatever it adds after this when it next looks
      // (`abandoned`).
      teardown(session);

      // The buffer stays for its TTL, marked: a RESUME from now on, here or on another
      // instance, gets INVALID_SESSION, since what's published from now on isn't buffered.
      logger.debug({ sessionId }, 'connection closed');
    },
  });

/**
 * Sweep of dead connections. A socket can stay open at the TCP level long after there's
 * nobody on the other side anymore; the heartbeat is the only thing that tells a live
 * connection from a ghost taking up memory.
 */
const sweeper = setInterval(() => {
  const deadline = Date.now() - HEARTBEAT_INTERVAL * HEARTBEAT_GRACE;

  for (const session of sessions.values()) {
    if (session.lastHeartbeat < deadline) {
      logger.info({ sessionId: session.id }, 'no heartbeat, closing');
      closeWith(session, CloseCode.UNKNOWN_ERROR);
    }
  }
}, HEARTBEAT_INTERVAL);

let listenSocket: us_listen_socket | null = null;

app.listen(env.GATEWAY_HOST, env.GATEWAY_PORT, (token) => {
  if (!token) {
    logger.error({ port: env.GATEWAY_PORT }, 'the gateway could not listen');
    process.exit(1);
  }
  listenSocket = token;
  logger.info({ host: env.GATEWAY_HOST, port: env.GATEWAY_PORT }, 'gateway listening');
});

/**
 * `/metrics` (Prometheus) on a separate port, never on the public one (docs/09). On the hosting
 * platform the public domain only points to `GATEWAY_PORT`: this one can only be reached
 * through the private network. Without `GATEWAY_METRICS_PORT`, it isn't opened.
 */
let metricsSocket: us_listen_socket | null = null;
const metricsPort = env.GATEWAY_METRICS_PORT;
if (metricsPort !== undefined) {
  App()
    .get('/metrics', (res) => {
      res.writeHeader('content-type', 'text/plain; version=0.0.4').end(metrics.render());
    })
    .any('/*', (res) => {
      res.writeStatus('404 Not Found').end();
    })
    .listen(env.GATEWAY_METRICS_HOST, metricsPort, (token) => {
      if (!token) {
        logger.error({ port: metricsPort }, 'the metrics port could not listen');
        process.exit(1);
      }
      metricsSocket = token;
      logger.info(
        { host: env.GATEWAY_METRICS_HOST, port: metricsPort },
        'metrics listening (private network only)',
      );
    });
}

// The permission cache lives in each instance's memory, so invalidations arrive through
// Valkey. Without this, changing a permission would only take effect where the change was
// made and the other instances would keep fanning out for up to five minutes.
timeouts.onEnd(viewChanged);
onCustomStatusExpired(announceCustomStatus);
void permissions.listen(subscriber, viewChanged).catch((error: unknown) => {
  logger.error({ err: error }, 'could not listen to permission invalidations');
  captureError(error, 'invalidations');
});
// Same with the game covers: the staff panel changes them.
void listenForCovers().catch((error: unknown) => {
  logger.error({ err: error }, 'could not listen to cover changes');
  captureError(error, 'invalidations');
});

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

const close = (signal: NodeJS.Signals): void => {
  logger.info({ signal }, 'closing gateway');
  clearInterval(sweeper);
  stopTimingSummaries();

  if (listenSocket) {
    us_listen_socket_close(listenSocket);
    listenSocket = null;
  }
  if (metricsSocket) {
    us_listen_socket_close(metricsSocket);
    metricsSocket = null;
  }

  // Closed with 4000, the code of a drop: clients reconnect with their usual wait, spread
  // out. Their RESUME on another instance gets INVALID_SESSION (the close marks each buffer
  // closed, `teardown`), since what's published until they reconnect reaches nobody, and they
  // identify. The marks go out before Valkey's QUIT below, on the same connection.
  for (const session of sessions.values()) closeWith(session, CloseCode.UNKNOWN_ERROR);

  // The generator, quarantined before closing Valkey (nothing is generated anymore).
  // `finally`: with the rejections net above, a Valkey that fails to close would otherwise
  // leave the process hanging instead of exiting.
  void generator
    .release()
    .catch(() => undefined)
    .then(() => closeValkey())
    .catch(logFailure('close Valkey'))
    .finally(() => {
      process.exit(0);
    });
};

process.on('SIGINT', close);
process.on('SIGTERM', close);

/**
 * The bot gateway's limits (docs/03, the bot gateway, limits; docs/12, 12.5):
 *
 * - **frames per connection**, in memory: 120 every 60 s, heartbeats included (Discord's), or
 *   `4008`. A socket lives in one instance; checking Valkey per frame would cost a round trip
 *   per heartbeat;
 * - **`IDENTIFY` per application**, in Valkey (any instance can get it): one every 5 s
 *   (`max_concurrency: 1`) and 1000 per UTC day, or `4008`. `GET /api/v10/gateway/bot` reads the
 *   same counter (`botIdentifyDayKey`) for `session_start_limit`;
 * - **`RESUME` per application**, in Valkey: 20 a minute, or `INVALID_SESSION` (`RESUMES`);
 * - **sessions per application**: 2 at once, and the third closes the oldest;
 * - **no per-IP limit** on connections: a bot's shards come from one IP, and its limits go by
 *   application. Only **failed token checks** count per IP (U20): 1000 every 10 minutes, and
 *   past it that IP is turned away for 10 minutes (`AUTH_FAILURES`).
 */
import { IDENTIFY_DAILY_LIMIT } from '@klang/bot-api';
import { TOKEN_BUCKET_SCRIPT, type Bucket } from '@klang/shared';
import { botIdentifyDayKey, botIdentifyLockKey, utcDayEnd } from '@klang/shared/server-only';

import { valkey } from './valkey.js';

export const FRAMES: Bucket = { name: 'bot-frames', capacity: 120, windowSeconds: 60 };

/**
 * `RESUME` per application, in Valkey (any instance can get it): 20 a minute. A bot resumes
 * after its connection drops, a few times at most; without a cap, a loop of new connections
 * that each resume (there's no per-IP limit) cost a token check, the buffer and, before, a
 * presence to every server, without ever touching the `IDENTIFY` limits (docs/09, the 0.0.25
 * review). Past it, `INVALID_SESSION`: the bot has to `IDENTIFY`, which has its own limits.
 */
export const RESUMES: Bucket = { name: 'bot-resume', capacity: 20, windowSeconds: 60 };

/**
 * Spends one `RESUME` of the application: false past `RESUMES`. Spent after the token is
 * checked, so a forged token with someone else's id can't use up their resumes. Without Valkey
 * it lets it through, like `spendIdentify`.
 */
export async function spendResume(applicationId: bigint): Promise<boolean> {
  try {
    const [allowed] = (await valkey.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      `rl:${RESUMES.name}:${applicationId.toString()}`,
      String(RESUMES.capacity),
      String(RESUMES.capacity / RESUMES.windowSeconds),
      String(Date.now()),
    )) as [number, number, number];
    return allowed === 1;
  } catch {
    return true;
  }
}

/**
 * Failed token checks per IP (U20, decided on 16 November 2026; docs/03, the bot gateway,
 * limits): an `IDENTIFY` or `RESUME` closed with `4004`. Each one costs a query by primary key
 * (the CRC, which anyone can compute, lets it through), and the connections have no per-IP cap,
 * so without this there was no ceiling. 1000 every 10 minutes is far above a bot whose token
 * was reset restarting in a loop, even with a few of them behind one host's IP. In Valkey, so
 * every instance counts the same IP; an IPv6 by its /64 (`ipBucketKey`), as the rest.
 */
export const AUTH_FAILURES: Bucket = {
  name: 'bot-gw-auth-failures',
  capacity: 1000,
  windowSeconds: 10 * 60,
};

/** How long an IP past `AUTH_FAILURES` is turned away, in this instance's memory. */
const AUTH_BLOCK_MS = 10 * 60 * 1000;
/** At most this many blocked IPs remembered (the oldest go first). */
const MAX_BLOCKED_IPS = 10_000;

const blockedIps = new Map<string, number>();

/**
 * How long this IP is still turned away, in ms, or 0. In memory, without Valkey: it's asked on
 * every upgrade. The bucket is shared and the block isn't, so each instance blocks the IP as
 * soon as it fails once more there (as `/api/v10`'s invalid requests).
 */
export function authBlockedFor(ip: string, now: number = Date.now()): number {
  const until = blockedIps.get(ip);
  if (until === undefined) return 0;
  if (until <= now) {
    blockedIps.delete(ip);
    return 0;
  }
  return until - now;
}

/** A failed token check counts against its IP; past the ceiling, the IP is turned away. */
export async function countAuthFailure(ip: string): Promise<void> {
  try {
    const [allowed] = (await valkey.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      `rl:${AUTH_FAILURES.name}:${ip}`,
      String(AUTH_FAILURES.capacity),
      String(AUTH_FAILURES.capacity / AUTH_FAILURES.windowSeconds),
      String(Date.now()),
    )) as [number, number, number];
    if (allowed === 1) return;
  } catch {
    // Without Valkey nothing is counted: the token check itself still says no.
    return;
  }
  if (blockedIps.size >= MAX_BLOCKED_IPS) {
    const oldest = blockedIps.keys().next().value;
    if (oldest !== undefined) blockedIps.delete(oldest);
  }
  blockedIps.set(ip, Date.now() + AUTH_BLOCK_MS);
}

/** `max_concurrency: 1`: one `IDENTIFY` every 5 s per application. */
export const IDENTIFY_INTERVAL_MS = 5_000;

/** Sessions open at once per application (one shard, and a second while a bot restarts). */
export const MAX_SESSIONS_PER_APPLICATION = 2;

/**
 * Spends one `IDENTIFY` of the application: false if it identified less than 5 s ago or it has
 * used up today's (the UTC day, as Discord). One round trip. Without Valkey it lets it through: the session wouldn't get
 * far anyway, and closing the door on every bot for a failure of ours is worse.
 */
export async function spendIdentify(applicationId: bigint): Promise<boolean> {
  try {
    const now = Date.now();
    const dayKey = botIdentifyDayKey(applicationId, now);
    const results = await valkey
      .multi()
      .set(botIdentifyLockKey(applicationId), '1', 'PX', IDENTIFY_INTERVAL_MS, 'NX')
      .incr(dayKey)
      .pexpireat(dayKey, utcDayEnd(now))
      .exec();
    const [lock, count] = (results ?? []).map(([, value]) => value);
    return lock === 'OK' && typeof count === 'number' && count <= IDENTIFY_DAILY_LIMIT;
  } catch {
    return true;
  }
}

/** `bot-gw:sessions:{applicationId}`: session id → when it started (ms). */
function sessionOrderKey(applicationId: bigint): string {
  return `bot-gw:sessions:${applicationId.toString()}`;
}

/** How long an entry stays without being renewed (a dead instance doesn't hold a place forever). */
const SESSION_ORDER_TTL_SECONDS = 10 * 60;

/**
 * Records a live session and returns the ones over the cap, oldest first (almost always none). A
 * resumed session keeps its place (`NX`).
 */
export async function admitSession(applicationId: bigint, sessionId: string): Promise<string[]> {
  const key = sessionOrderKey(applicationId);
  const results = await valkey
    .multi()
    .zadd(key, 'NX', Date.now(), sessionId)
    .zrange(key, 0, -1)
    .expire(key, SESSION_ORDER_TTL_SECONDS)
    .exec();
  const ids = (results?.[1]?.[1] ?? []) as string[];
  if (ids.length <= MAX_SESSIONS_PER_APPLICATION) return [];
  const evicted = ids.slice(0, ids.length - MAX_SESSIONS_PER_APPLICATION);
  await valkey.zrem(key, ...evicted);
  return evicted;
}

/** Keeps the session's place alive (each heartbeat). */
export async function touchSession(applicationId: bigint): Promise<void> {
  await valkey.expire(sessionOrderKey(applicationId), SESSION_ORDER_TTL_SECONDS);
}

export async function forgetSession(applicationId: bigint, sessionId: string): Promise<void> {
  await valkey.zrem(sessionOrderKey(applicationId), sessionId);
}

/**
 * The application's most recent live session, wherever it is (`bot-gw:sessions:{id}`, by when it
 * started), or `null` (none, or Valkey didn't answer). An interaction goes to one session only,
 * as Discord sends it to one shard: with `shards: 1`, the newest one (docs/03, the bot gateway,
 * `INTERACTION_CREATE`). A resumed session keeps its place.
 */
export async function newestSession(applicationId: bigint): Promise<string | null> {
  try {
    const [id] = await valkey.zrange(sessionOrderKey(applicationId), -1, -1);
    return id ?? null;
  } catch {
    return null;
  }
}

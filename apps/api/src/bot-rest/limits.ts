/**
 * The rate limits of `/api/v10` (Klang 0.0.25; docs/12, 5.3 and 12.5): the same token buckets
 * in Valkey as the rest of the API (rate-limit.ts), told the way Discord's libraries read them.
 *
 * - **Per route** (`X-RateLimit-*`): the buckets the services already use (`BUCKETS.message` per
 *   channel, `messageEdit`, `reaction`, `typing`, `dmCreate`) and, from U20, the reads' own
 *   (`READ_BUCKETS`), with `Limit`, `Remaining`, `Reset`
 *   (Unix seconds with decimals), `Reset-After` (seconds) and `Bucket` (an opaque id). The
 *   libraries send one request at a time per bucket and read the headers of each answer, so a
 *   bucket that refills continuously is told as: "when it's empty, wait for the next token;
 *   otherwise, it's full again at `Reset`".
 * - **Global**: 50 requests a second per bot (per IP without a token). No headers while it
 *   holds, as in Discord; past it, a `429` with `global: true`.
 * - **Invalid requests**: 10 000 answers 401, 403 or 429 every 10 minutes per IP, and then that
 *   IP is turned away for 10 minutes (in this process: the bucket is shared, the block isn't,
 *   so each API blocks it as soon as it answers it once more).
 */
import { createHash } from 'node:crypto';

import type { Bucket } from '@klang/shared';
import type { FastifyReply } from 'fastify';

import { valkey } from '../valkey.js';

export const BOT_BUCKETS = {
  /** Every request of a bot (docs/12, 12.5: 50/s, as Discord). */
  global: { name: 'bot-global', capacity: 50, windowSeconds: 1 },
  /** Every request without a valid token (`GET /gateway`, a 401), per IP. */
  globalIp: { name: 'bot-global-ip', capacity: 50, windowSeconds: 1 },
  /** Answers 401, 403 and 429 per IP (Discord's "invalid request limit"). */
  invalid: { name: 'bot-invalid', capacity: 10_000, windowSeconds: 10 * 60 },
} as const satisfies Record<string, Bucket>;

/**
 * The reads' buckets (U20, decided on 16 November 2026; docs/01, rate limits): per bot, whatever
 * the server or the channel, because what they protect is Postgres, and a bot in 100 servers
 * would otherwise get 100 buckets. Before, a read only spent the global 50 a second: a page of
 * 1000 members or of 100 messages fifty times a second, per bot. The heavy lists get the
 * smallest; looking one thing up, more.
 */
export const READ_BUCKETS = {
  /** `GET /guilds/{id}/members`: up to 1000 a page. */
  members: { name: 'bot-read-members', capacity: 10, windowSeconds: 10 },
  /** `GET /channels/{id}/messages`: up to 100 a page. */
  messages: { name: 'bot-read-messages', capacity: 10, windowSeconds: 5 },
  /** `GET /channels/{id}/messages/{id}` and `GET /channels/{id}`. */
  message: { name: 'bot-read-message', capacity: 50, windowSeconds: 10 },
  /** `GET /guilds/{id}`, its channels and its roles, and `GET /users/@me/guilds`. */
  guild: { name: 'bot-read-guild', capacity: 10, windowSeconds: 10 },
  /**
   * `GET /users/{id}`, `GET /guilds/{id}/members/{user}` and (U19) `GET /guilds/{id}/bans/{user}`:
   * looking someone up.
   */
  users: { name: 'bot-read-users', capacity: 20, windowSeconds: 5 },
  /**
   * `GET /guilds/{id}/invites` and `GET /channels/{id}/invites` (0.0.26, U19): up to 500 a page.
   * `GET /invites/{code}` spends the people's `invite-preview` instead, per bot.
   */
  invites: { name: 'bot-read-invites', capacity: 10, windowSeconds: 10 },
  /** `GET /guilds/{id}/audit-logs` (0.0.26, U19): up to 100 entries and their users. */
  auditLog: { name: 'bot-read-audit-log', capacity: 10, windowSeconds: 10 },
  /** `GET /guilds/{id}/bans` (U19): up to 1000 a page, like the members. */
  bans: { name: 'bot-read-bans', capacity: 10, windowSeconds: 10 },
  /**
   * The application's commands (0.0.26, U2): the lists, one command and the permissions, global
   * or of a server. Up to 130 commands a list.
   */
  commands: { name: 'bot-read-commands', capacity: 20, windowSeconds: 10 },
  /**
   * A channel's or a server's webhooks and one webhook (0.0.28, U6): up to 50, each with its
   * token decrypted.
   */
  webhooks: { name: 'bot-read-webhooks', capacity: 10, windowSeconds: 10 },
} as const satisfies Record<string, Bucket>;

/**
 * Managing a server (0.0.26, U19; docs/01, rate limits), per bot and server: changing, reordering
 * and deleting channels and their overwrites, and creating, changing, reordering and deleting
 * roles. The app has no bucket of its own for these (only the global one); a bot does them in
 * loops (syncing roles from a file, a setup command), and each one rebuilds every connected
 * view of the server. Creating channels and invites keep the server's buckets they share with
 * the people (`channel-create`, `invite-create`).
 */
export const MANAGE_BUCKETS = {
  channels: { name: 'bot-manage-channels', capacity: 20, windowSeconds: 10 },
  roles: { name: 'bot-manage-roles', capacity: 20, windowSeconds: 10 },
} as const satisfies Record<string, Bucket>;

/**
 * Registering commands (0.0.26, U2; docs/01, rate limits): every `POST`, `PATCH`, `DELETE` and bulk
 * `PUT` of an application's commands, global or of any server, share one bucket **per
 * application**. A library sends its whole list once when it starts (one `PUT` per scope), so 20
 * every 20 seconds lets a bot in many servers sync them all in a minute or two (the libraries
 * wait for the headers), and keeps a loop from rewriting the table and invalidating every cache.
 * The 200 creations a day per server go apart (a counter in Valkey, `commands.ts`).
 */
export const COMMAND_WRITE_BUCKET = {
  name: 'bot-commands-write',
  capacity: 20,
  windowSeconds: 20,
} as const satisfies Bucket;

/** How long an IP over the invalid requests' limit is turned away. */
const INVALID_BLOCK_MS = 10 * 60 * 1000;
/** At most this many blocked IPs remembered (the oldest go first). */
const MAX_BLOCKED_IPS = 10_000;

/**
 * The token bucket of `TOKEN_BUCKET_SCRIPT` (@klang/shared), with the same key and fields so both
 * read the same bucket, but returning the tokens left **with their decimals** (Valkey turns a
 * Lua number into an integer, so it goes as text): the headers need to know when the next one
 * comes, not only how many there are.
 *
 * KEYS[1] the key; ARGV: capacity, refill per second, now in ms. Returns `{ allowed, tokens }`.
 */
const EXACT_BUCKET_SCRIPT = `
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'updated')
local capacity = tonumber(ARGV[1])
local refillPerSecond = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

local tokens = tonumber(bucket[1])
local updated = tonumber(bucket[2])
if tokens == nil then
  tokens = capacity
  updated = now
end

tokens = math.min(capacity, tokens + math.max(0, now - updated) / 1000 * refillPerSecond)

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refillPerSecond * 1000) + 1000)

return { allowed, tostring(tokens) }
`;

/** What a bucket says after asking it for a token. */
export interface BucketState {
  readonly allowed: boolean;
  /** Whole tokens left. */
  readonly remaining: number;
  /**
   * When it's worth asking again, in ms: with tokens left, when it's full; empty, when the next
   * token comes (the wait of a `429` too).
   */
  readonly resetAfterMs: number;
}

/** The bucket's state from its tokens after asking (pure, for the tests). */
export function bucketState(bucket: Bucket, allowed: boolean, tokens: number): BucketState {
  const perMs = bucket.capacity / bucket.windowSeconds / 1000;
  const remaining = Math.max(0, Math.floor(tokens));
  const missing = remaining > 0 ? bucket.capacity - tokens : 1 - tokens;
  return { allowed, remaining, resetAfterMs: Math.max(0, Math.ceil(missing / perMs)) };
}

/** Spends a token of the bucket for that subject, if there's one. */
export async function takeToken(
  bucket: Bucket,
  subject: string,
  now: number = Date.now(),
): Promise<BucketState> {
  const [allowed, tokens] = (await valkey.eval(
    EXACT_BUCKET_SCRIPT,
    1,
    `rl:${bucket.name}:${subject}`,
    String(bucket.capacity),
    String(bucket.capacity / bucket.windowSeconds),
    String(now),
  )) as [number, string];
  return bucketState(bucket, allowed === 1, Number(tokens));
}

/** The opaque `X-RateLimit-Bucket` of a bucket: the same for every route that shares it. */
export function bucketId(bucket: Bucket): string {
  return createHash('sha256').update(`klang:${bucket.name}`).digest('hex').slice(0, 32);
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/** Discord's headers of a route's bucket. */
export function writeBucketHeaders(
  reply: FastifyReply,
  bucket: Bucket,
  state: BucketState,
  now: number = Date.now(),
): void {
  reply.header('x-ratelimit-limit', String(bucket.capacity));
  reply.header('x-ratelimit-remaining', String(state.remaining));
  reply.header('x-ratelimit-reset', seconds(now + state.resetAfterMs));
  reply.header('x-ratelimit-reset-after', seconds(state.resetAfterMs));
  reply.header('x-ratelimit-bucket', bucketId(bucket));
}

/**
 * A `429` of `/api/v10`: the plugin's error handler answers it with Discord's body
 * (`rateLimitedBody`) and headers (`Retry-After`, `X-RateLimit-Global`, `X-RateLimit-Scope`).
 */
export class BotRateLimitedError extends Error {
  constructor(
    readonly retryAfterMs: number,
    readonly scope: 'user' | 'global',
  ) {
    super('rate limited');
    this.name = 'BotRateLimitedError';
  }
}

/**
 * A route's bucket for this bot (the services call it through the context, `context.ts`): the
 * headers always, and a `429` (scope `user`) if it's empty.
 */
export async function enforceRouteBucket(
  reply: FastifyReply,
  bucket: Bucket,
  subject: string,
): Promise<void> {
  const now = Date.now();
  const state = await takeToken(bucket, subject, now);
  writeBucketHeaders(reply, bucket, state, now);
  if (!state.allowed) throw new BotRateLimitedError(state.resetAfterMs, 'user');
}

/** The global limit of a bot, or of an IP without a token: a `429` (scope `global`) past it. */
export async function enforceGlobal(bucket: Bucket, subject: string): Promise<void> {
  const state = await takeToken(bucket, subject);
  if (!state.allowed) throw new BotRateLimitedError(state.resetAfterMs, 'global');
}

// --- Invalid requests ---

const blockedIps = new Map<string, number>();

/** How long this IP is still turned away, in ms, or 0. */
export function ipBlockedFor(ip: string, now: number = Date.now()): number {
  const until = blockedIps.get(ip);
  if (until === undefined) return 0;
  if (until <= now) {
    blockedIps.delete(ip);
    return 0;
  }
  return until - now;
}

/** A 401, 403 or 429 counts against its IP; past the limit, the IP is turned away a while. */
export async function countInvalidRequest(ip: string): Promise<void> {
  const state = await takeToken(BOT_BUCKETS.invalid, ip);
  if (state.allowed) return;
  if (blockedIps.size >= MAX_BLOCKED_IPS) {
    const oldest = blockedIps.keys().next().value;
    if (oldest !== undefined) blockedIps.delete(oldest);
  }
  blockedIps.set(ip, Date.now() + INVALID_BLOCK_MS);
}

/** Only for the tests: forgets the blocked IPs of this process. */
export function forgetBlockedIps(): void {
  blockedIps.clear();
}

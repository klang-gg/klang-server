/**
 * Rate limit: what the API and the gateway share (docs/01-arquitectura.md, docs/09).
 *
 * It's a token bucket that refills continuously, not by fixed windows: with fixed
 * windows, whoever asks right before and right after the cut gets double.
 * Only the pure part lives here —the script, the in-memory count and which IP someone
 * comes from—; who runs it against Valkey is up to each app.
 */

export interface Bucket {
  /** Short name, the one that goes in the Valkey key (`rl:{name}:{sujeto}`). */
  readonly name: string;
  /** Requests that can be made in one burst. */
  readonly capacity: number;
  /** Seconds it takes to refill completely. */
  readonly windowSeconds: number;
}

/**
 * The bucket in Valkey, in Lua because it has to be atomic: reading, refilling and
 * consuming in three round trips leaves a window through which requests sneak in when
 * they arrive at the same time, which is exactly when it matters.
 *
 * KEYS[1] the key; ARGV: capacity, refill per second, now in ms.
 * Returns `{ allowed (0|1), remaining, seconds to retry }`.
 */
export const TOKEN_BUCKET_SCRIPT = `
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
-- It lives as long as it takes to fill up completely: after that, there's nothing to remember.
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / refillPerSecond * 1000) + 1000)

local retryAfter = 0
if allowed == 0 then
  retryAfter = math.ceil((1 - tokens) / refillPerSecond)
end

return { allowed, math.floor(tokens), retryAfter }
`;

/** An in-memory bucket: for what lives in a single process, like a gateway socket. */
export interface LocalBucket {
  tokens: number;
  updatedAt: number;
}

export function fullLocalBucket(bucket: Bucket, now: number): LocalBucket {
  return { tokens: bucket.capacity, updatedAt: now };
}

/**
 * Spends a token if there's any left. It mutates the bucket (it lives in the session and is
 * checked on every frame: creating an object per frame would be garbage for nothing).
 * Returns whether it's allowed.
 */
export function consumeLocal(state: LocalBucket, bucket: Bucket, now: number): boolean {
  const perSecond = bucket.capacity / bucket.windowSeconds;
  state.tokens = Math.min(
    bucket.capacity,
    state.tokens + (Math.max(0, now - state.updatedAt) / 1000) * perSecond,
  );
  state.updatedAt = now;
  if (state.tokens < 1) return false;
  state.tokens -= 1;
  return true;
}

/**
 * The caller's IP, knowing how many trusted proxies there are in front.
 *
 * Each proxy **appends** to `X-Forwarded-For` the IP of whoever talked to it, so the
 * reliable entries are the last ones: with one proxy (Cloudflare), the last one; with two
 * (Cloudflare and Coolify's), the second to last. The first one is written by the client if
 * it wants, and trusting it is giving away the per-IP rate limit: sending a different
 * header on every password attempt would be enough.
 *
 * With `hops` 0, or without a header, the socket's address is used.
 */
export function clientIp(forwardedFor: string | undefined, remote: string, hops: number): string {
  if (hops <= 0 || forwardedFor === undefined || forwardedFor.trim() === '') return remote;

  const chain = forwardedFor
    .split(',')
    .map((ip) => ip.trim())
    .filter((ip) => ip !== '');
  // Whoever is in front of the socket is the last proxy: what it wrote (and the trusted
  // ones before it) are the last `hops` entries, and the oldest of those is the client.
  // If there are fewer entries than hops, the oldest there is.
  const index = Math.max(0, chain.length - hops);
  return chain[index] ?? remote;
}

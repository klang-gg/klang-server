/**
 * A bot's token (Klang 0.0.25; docs/12, 12.5, the token; docs/09, bots and the public API).
 *
 * Three parts separated by dots, like Discord's, with a recognisable marker in the third:
 *
 * ```
 * <compatible id in base64url>.<created, 4 bytes in base64url>.klang_<32 base62><6 base62 CRC32>
 * <id>.<6>.klang_<38>
 * MTMyMzgw….Z0tC8w.klang_4Fh2kQ9x…
 * ```
 *
 * The example is cut on purpose: a whole one has the shape of a Discord token, and secret
 * scanners (GitHub's, the public export's check) stop on it.
 *
 * - **Part 1**: the bot's **compatible** id in decimal, in base64url without padding: what Discord
 *   does, and what tools that read the id from the token expect.
 * - **Part 2**: when it was created, Unix seconds as 4 big-endian bytes (6 characters). Not
 *   secret: it tells tokens apart.
 * - **Part 3**: `klang_`, 32 random base62 characters (~190 bits, `randomBytes` with rejection)
 *   and the CRC32 of `klang_` + those 32, in 6 base62 characters, like GitHub's tokens: a token
 *   copied wrong is rejected for free, before Valkey or Postgres.
 *
 * Only its SHA-256 is stored (`application_tokens.token_hash`): with 190 random bits there's
 * nothing to guess, so no slow hash. It's shown once, when created or reset.
 *
 * Server only (`node:crypto`, `node:zlib`): published in `@klang/shared/server-only`, for the API
 * (creating, resetting, `/api/v10`) and the bot gateway (`IDENTIFY`). Pure: no environment.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';

/** The marker at the start of the third part. */
export const BOT_TOKEN_MARKER = 'klang_';
const RANDOM_LENGTH = 32;
const CHECKSUM_LENGTH = 6;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** The largest multiple of 62 below 256: bytes from here up are thrown away (no bias). */
const REJECT_FROM = 62 * 4;

/**
 * The shape, for GitHub's secret scanning (docs/12, 12.5) and for checking a token without
 * touching anything: what a copied token has to look like.
 */
export const BOT_TOKEN_PATTERN =
  /^([A-Za-z0-9_-]{24,28})\.([A-Za-z0-9_-]{6})\.(klang_[A-Za-z0-9]{32})([A-Za-z0-9]{6})$/;

/**
 * Valkey's pubsub channel that tells the bot gateways and the APIs a token stopped working:
 * `{ applicationId }` (the internal id, as a string). Resetting the token, suspending or
 * deleting the application, or taking its owner out of the beta publish it.
 */
export const BOT_TOKEN_REVOKED_CHANNEL = 'bot:token-revoked';

/** How long `bot-token:{hash}` (→ the application) lives in Valkey. */
export const BOT_TOKEN_CACHE_SECONDS = 5 * 60;

/** The cache key of a token's hash: `bot-token:<hex>`. */
export function botTokenCacheKey(hash: Uint8Array): string {
  return `bot-token:${Buffer.from(hash).toString('hex')}`;
}

/**
 * An application's revocation epoch: `bot-token:epoch:{applicationId}`, a counter that every
 * revocation increments (after Postgres, before deleting the cache). `/api/v10` writes it next to
 * each token it caches, read **before** checking Postgres, and reads both together: a request
 * that checked the token just before a reset committed can still write its cache entry after the
 * reset deleted it, and that entry, with the old epoch, is a miss (docs/09, the 0.0.25 review).
 */
export function botTokenEpochKey(applicationId: bigint | string): string {
  return `bot-token:epoch:${applicationId.toString()}`;
}

/** How long an epoch lives: far longer than a cached token (`BOT_TOKEN_CACHE_SECONDS`). */
export const BOT_TOKEN_EPOCH_SECONDS = 24 * 60 * 60;

/**
 * The bot gateway's `IDENTIFY` count of an application on one UTC day (docs/03, the bot gateway,
 * limits): `bot-identify:{applicationId}:{YYYY-MM-DD}`, a counter the gateway increments on each
 * `IDENTIFY` and that expires when that day ends (`utcDayEnd`). `GET /api/v10/gateway/bot` reads
 * it for `session_start_limit.remaining`, and the time to `utcDayEnd` is its `reset_after`.
 */
export function botIdentifyDayKey(
  applicationId: bigint | string,
  now: number = Date.now(),
): string {
  return `bot-identify:${applicationId.toString()}:${new Date(now).toISOString().slice(0, 10)}`;
}

/** When the UTC day of `now` ends (ms): the daily `IDENTIFY` count starts again. */
export function utcDayEnd(now: number = Date.now()): number {
  const day = new Date(now);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
}

/** One `IDENTIFY` every 5 s per application (`max_concurrency: 1`): a key that lives 5 s. */
export function botIdentifyLockKey(applicationId: bigint | string): string {
  return `bot-identify:lock:${applicationId.toString()}`;
}

function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= REJECT_FROM) continue;
      out += BASE62.charAt(byte % 62);
      if (out.length === length) break;
    }
  }
  return out;
}

function base62(value: number, length: number): string {
  let rest = value;
  let out = '';
  while (rest > 0) {
    out = BASE62.charAt(rest % 62) + out;
    rest = Math.floor(rest / 62);
  }
  return out.padStart(length, '0');
}

function checksumOf(body: string): string {
  return base62(crc32(body), CHECKSUM_LENGTH);
}

/**
 * A new token for a bot. `compatId` is the bot's **compatible** id (`toCompatId`); `now`, in ms,
 * only so the tests can fix it.
 */
export function generateBotToken(compatId: bigint, now: number = Date.now()): string {
  const id = Buffer.from(compatId.toString(), 'utf8').toString('base64url');
  const seconds = Buffer.alloc(4);
  seconds.writeUInt32BE(Math.floor(now / 1000) >>> 0);
  const body = BOT_TOKEN_MARKER + randomBase62(RANDOM_LENGTH);
  return `${id}.${seconds.toString('base64url')}.${body}${checksumOf(body)}`;
}

/**
 * What a token says before looking it up: the bot's id as it travels in it (the **compatible**
 * one; the caller translates it with `fromAnyId`) and when it was created. `null` if the shape
 * or the CRC don't hold, which is a 401 (`/api/v10`) or a `4004` (the bot gateway) without
 * touching Valkey or Postgres.
 */
export function parseBotToken(
  token: string,
): { readonly id: bigint; readonly createdAt: number } | null {
  if (token.length > 120) return null;
  const match = BOT_TOKEN_PATTERN.exec(token);
  if (!match) return null;
  const [, idPart = '', createdPart = '', body = '', checksum = ''] = match;
  if (checksumOf(body) !== checksum) return null;

  const decimal = Buffer.from(idPart, 'base64url').toString('utf8');
  if (!/^\d{1,20}$/.test(decimal)) return null;
  const created = Buffer.from(createdPart, 'base64url');
  if (created.length !== 4) return null;
  return { id: BigInt(decimal), createdAt: created.readUInt32BE() * 1000 };
}

/** The SHA-256 of the whole token: the only thing stored. */
export function hashBotToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Whether two hashes are the same, in constant time. */
export function sameBotTokenHash(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

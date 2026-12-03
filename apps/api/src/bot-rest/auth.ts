/**
 * Who a request to `/api/v10` is (Klang 0.0.25; docs/12, 12.5, the token; docs/09, bots and the
 * public API): `Authorization: Bot <token>`, nothing else. No cookies (a session doesn't open
 * `/api/v10`) and no `Bearer` (there are no OAuth2 user tokens yet): both are a 401.
 *
 * Checking a token, cheapest first:
 *
 * 1. the shape and the CRC (`parseBotToken`): a token copied wrong never reaches Valkey;
 * 2. this process's memory (60 s), dropped at once by `bot:token-revoked`;
 * 3. Valkey, `bot-token:{sha256}` → the application (5 min), which resetting the token,
 *    suspending or deleting the application and taking its owner out of the beta delete. Each
 *    entry carries the application's revocation epoch (`bot-token:epoch:{id}`) as it was before
 *    Postgres was asked, and both are read at once: an entry written by a request that checked
 *    the token just before a revocation committed (and so after its delete) is a miss;
 * 4. Postgres: the token's row by its primary key (the id travels in the token), its hash
 *    compared in constant time, and the application alive, not suspended, with its owner in
 *    the beta and its user a bot. Then `last_used_at`, at most once an hour. One suspended
 *    only because its owner's account was stopped (`owner_blocked`, U20) is lifted right there
 *    if that's over (a suspension that ran out): nothing else notices it.
 *
 * The token itself is never stored, logged nor kept: only its hash, as a cache key.
 */
import { and, eq, liftOwnerBlockedApplications, schema } from '@klang/db';
import { OWNER_BLOCKED_REASON, fromAnyId } from '@klang/shared';
import {
  BOT_TOKEN_CACHE_SECONDS,
  BOT_TOKEN_REVOKED_CHANNEL,
  botTokenCacheKey,
  botTokenEpochKey,
  hashBotToken,
  parseBotToken,
  sameBotTokenHash,
} from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';

import { announceApplicationCommandsChanged } from '../command-catalogue.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { logger } from '../logger.js';
import { valkey } from '../valkey.js';

/** The bot a valid token belongs to. */
export interface BotPrincipal {
  /** The application's id, which is also its bot user's. */
  readonly applicationId: bigint;
  /** `applications.flags`: the privileged intents switched on (Discord's application flags). */
  readonly flags: number;
  /**
   * Who owns it (U20): the owner's feature limits apply to their bot too (plugin.ts), as a
   * `direct_messages` limit.
   */
  readonly ownerId: bigint;
}

/** How long a checked token is kept in this process's memory. */
const MEMORY_TTL_MS = 60_000;
/** At most this many tokens in memory; past it, the oldest go. */
const MEMORY_MAX = 10_000;
/** `last_used_at` is written at most once an hour (docs/12, 12.5). */
const LAST_USED_EVERY_MS = 60 * 60 * 1000;

interface MemoryEntry {
  readonly principal: BotPrincipal;
  readonly expiresAt: number;
}

/** By the token's hash (hex). */
const memory = new Map<string, MemoryEntry>();

/**
 * How many revocations this process has heard, in all and per application. A check that saw
 * one arrive while it waited for Valkey or Postgres doesn't trust what it read: it may be from
 * before the change, and keeping it would undo the revocation for a minute.
 */
let allRevocations = 0;
const revocations = new Map<bigint, number>();

function revocationsOf(applicationId: bigint): number {
  return allRevocations + (revocations.get(applicationId) ?? 0);
}

/** The token of an `Authorization` header, or `null` if it isn't `Bot <token>`. */
export function botTokenOf(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bot\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

function remember(key: string, principal: BotPrincipal): void {
  if (memory.size >= MEMORY_MAX) {
    const oldest = memory.keys().next().value;
    if (oldest !== undefined) memory.delete(oldest);
  }
  memory.set(key, { principal, expiresAt: Date.now() + MEMORY_TTL_MS });
}

/**
 * What Valkey keeps of a token: the application, its flags and the application's revocation
 * epoch when it was checked, as JSON. Another epoch than the current one is a miss.
 */
function readCached(raw: string | null, applicationId: bigint, epoch: string): BotPrincipal | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as {
      applicationId?: unknown;
      flags?: unknown;
      epoch?: unknown;
      ownerId?: unknown;
    };
    if (parsed.applicationId !== applicationId.toString()) return null;
    if (parsed.epoch !== epoch) return null;
    if (typeof parsed.flags !== 'number' || !Number.isInteger(parsed.flags)) return null;
    // An entry without its owner (written before U20) is a miss: Postgres has it.
    if (typeof parsed.ownerId !== 'string' || !/^\d{1,20}$/.test(parsed.ownerId)) return null;
    return { applicationId, flags: parsed.flags, ownerId: BigInt(parsed.ownerId) };
  } catch {
    // Anything else (an older value, a bare id) is a miss: Postgres decides.
    return null;
  }
}

/** The application of a token from Postgres, if the token is its live one and it may be used. */
async function fromDatabase(applicationId: bigint, hash: Buffer): Promise<BotPrincipal | null> {
  const [row] = await db
    .select({
      tokenHash: schema.applicationTokens.tokenHash,
      lastUsedAt: schema.applicationTokens.lastUsedAt,
      flags: schema.applications.flags,
      ownerId: schema.applications.ownerId,
      suspendedAt: schema.applications.suspendedAt,
      suspensionReason: schema.applications.suspensionReason,
      deletedAt: schema.applications.deletedAt,
      isBot: schema.users.bot,
      developer: schema.botDevelopers.userId,
    })
    .from(schema.applicationTokens)
    .innerJoin(
      schema.applications,
      eq(schema.applications.id, schema.applicationTokens.applicationId),
    )
    .innerJoin(schema.users, eq(schema.users.id, schema.applications.id))
    .leftJoin(schema.botDevelopers, eq(schema.botDevelopers.userId, schema.applications.ownerId))
    .where(eq(schema.applicationTokens.applicationId, applicationId))
    .limit(1);
  if (!row || !sameBotTokenHash(row.tokenHash, hash)) return null;
  if (row.deletedAt !== null || !row.isBot) return null;
  if (row.suspendedAt !== null) {
    // Stopped only by its owner's account: if that's over, it works again (U20).
    if (row.suspensionReason !== OWNER_BLOCKED_REASON) return null;
    const lifted = await liftOwnerBlockedApplications(db, row.ownerId);
    // Its commands come back to the lists (0.0.26); the announcement never throws.
    for (const id of lifted) void announceApplicationCommandsChanged(id);
    if (!lifted.includes(applicationId)) return null;
  }
  // Out of the beta, its applications are suspended (docs/12, 12.5); this is the safety net.
  if (row.developer === null) return null;

  const now = Date.now();
  if (row.lastUsedAt === null || now - row.lastUsedAt.getTime() >= LAST_USED_EVERY_MS) {
    // Only bookkeeping: if it fails, the request goes on.
    void db
      .update(schema.applicationTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(
        and(
          eq(schema.applicationTokens.applicationId, applicationId),
          eq(schema.applicationTokens.tokenHash, hash),
        ),
      )
      .catch((error: unknown) => {
        logger.warn({ err: error }, 'bot token: cannot write last_used_at');
      });
  }
  return { applicationId, flags: row.flags, ownerId: row.ownerId };
}

/**
 * The bot behind an `Authorization` header, or `null` (a 401): bots switched off
 * (`BOTS_ENABLED`), no `Bot` token, a malformed one, an unknown one, or one whose application
 * can't be used.
 */
export async function authenticateBot(
  header: string | undefined,
  retried = false,
): Promise<BotPrincipal | null> {
  if (!env.BOTS_ENABLED) return null;
  const token = botTokenOf(header);
  if (token === null) return null;
  const parsed = parseBotToken(token);
  if (parsed === null) return null;
  const applicationId = fromAnyId(parsed.id);
  if (applicationId === null) return null;

  const hash = hashBotToken(token);
  const key = hash.toString('hex');
  const remembered = memory.get(key);
  if (remembered !== undefined) {
    if (remembered.expiresAt > Date.now() && remembered.principal.applicationId === applicationId) {
      return remembered.principal;
    }
    memory.delete(key);
  }

  const heard = revocationsOf(applicationId);
  const cacheKey = botTokenCacheKey(hash);
  // The entry and the epoch in one round trip; the epoch, before Postgres is asked.
  const [raw, storedEpoch] = await valkey.mget(cacheKey, botTokenEpochKey(applicationId));
  const epoch = storedEpoch ?? '0';
  const cached = readCached(raw ?? null, applicationId, epoch);
  if (cached !== null && revocationsOf(applicationId) === heard) {
    remember(key, cached);
    return cached;
  }

  const principal = cached === null ? await fromDatabase(applicationId, hash) : null;
  if (principal !== null) {
    await valkey.set(
      cacheKey,
      JSON.stringify({
        applicationId: principal.applicationId.toString(),
        flags: principal.flags,
        ownerId: principal.ownerId.toString(),
        epoch,
      }),
      'EX',
      BOT_TOKEN_CACHE_SECONDS,
    );
  }
  // A revocation of this application arrived meanwhile: what was read may be from before it.
  // Once more, now that it's in Postgres (whoever revokes publishes after committing).
  if (revocationsOf(applicationId) !== heard) {
    return retried ? null : authenticateBot(header, true);
  }
  if (principal !== null) remember(key, principal);
  return principal;
}

/** Drops this process's checked tokens: an application's, or all of them. */
export function forgetBotTokens(applicationId?: bigint): void {
  if (applicationId === undefined) {
    allRevocations++;
    memory.clear();
    return;
  }
  revocations.set(applicationId, (revocations.get(applicationId) ?? 0) + 1);
  for (const [key, entry] of memory) {
    if (entry.principal.applicationId === applicationId) memory.delete(key);
  }
}

let subscriber: Valkey | null = null;

/**
 * Listens to `bot:token-revoked` (`{ applicationId }`): that application's tokens leave this
 * process's memory at once (Valkey's key was already deleted by whoever published). Its own
 * connection, opened on startup; if it drops, everything is forgotten when it comes back (a
 * notice may have been lost).
 */
export function subscribeToBotTokenRevocations(): void {
  if (subscriber) return;
  subscriber = new Valkey(env.VALKEY_URL);
  let firstTime = true;
  subscriber.on('ready', () => {
    if (!firstTime) forgetBotTokens();
    firstTime = false;
  });
  subscriber.on('message', (channel: string, raw: string) => {
    if (channel !== BOT_TOKEN_REVOKED_CHANNEL) return;
    try {
      const { applicationId } = JSON.parse(raw) as { applicationId?: unknown };
      if (typeof applicationId === 'string' && /^\d{1,20}$/.test(applicationId)) {
        forgetBotTokens(BigInt(applicationId));
        return;
      }
    } catch {
      // Unreadable: everything goes, below.
    }
    forgetBotTokens();
  });
  subscriber.subscribe(BOT_TOKEN_REVOKED_CHANNEL).catch((error: unknown) => {
    logger.error({ err: error }, 'bot tokens: cannot listen to revocations');
  });
}

export async function unsubscribeFromBotTokenRevocations(): Promise<void> {
  const connection = subscriber;
  subscriber = null;
  if (connection) await connection.quit().catch(() => undefined);
}

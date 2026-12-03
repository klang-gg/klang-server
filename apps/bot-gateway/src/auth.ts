/**
 * Who a token is (docs/03, the bot gateway, `IDENTIFY`; docs/12, 12.5, the token).
 *
 * In this order, and the first that fails is a `4004`:
 * 1. its shape and its CRC, for free: a token copied wrong reaches neither Valkey nor Postgres;
 * 2. the bot's id from its first part (compatible or internal, `fromAnyId`);
 * 3. one query by primary key: the application, its token's hash, its bot user and whether its
 *    owner is on the beta's list; the hash is compared in constant time;
 * 4. the application is neither deleted nor suspended, its owner is still on the list, and bots
 *    are on (`BOTS_ENABLED`);
 * 5. its owner's own account isn't stopped (U20): a ban or a suspension of the owner suspends
 *    the application (`owner_blocked`), and one whose reason was only that is lifted right here
 *    once it's over (a suspension that ran out). Checking the owner again is the net for a
 *    decision a 0.0.24 API took while the deploy switched.
 *
 * The API keeps `bot-token:{hash}` in Valkey for `/api/v10`, where every request checks the
 * token. Here it's checked once per connection and the application's row is needed anyway (its
 * flags, whether it's suspended): the cache would save nothing. What makes a token stop working
 * at once is `bot:token-revoked` (gateway.ts), not a cache.
 */
import { and, eq, liftOwnerBlockedApplications, ownerKeepsBotsStopped, schema } from '@klang/db';
import { OWNER_BLOCKED_REASON, fromAnyId } from '@klang/shared';
import { hashBotToken, parseBotToken, sameBotTokenHash } from '@klang/shared/server-only';

import { db } from './db.js';
import { env } from './env.js';

type UserRow = typeof schema.users.$inferSelect;

export interface AuthenticatedBot {
  /** The application's id, which is its bot user's (internal). */
  readonly applicationId: bigint;
  /** `applications.flags`: the privileged intents, with Discord's bits. */
  readonly flags: number;
  readonly user: UserRow;
}

/** `last_used_at` is written at most once an hour (docs/12, 12.5). */
const LAST_USED_EVERY_MS = 60 * 60 * 1000;

/**
 * Just the token's application id, without touching anything: what the revocation notice is
 * matched against while the query is on its way. `null` if the token doesn't hold.
 */
export function applicationIdOfToken(token: string): bigint | null {
  const parsed = parseBotToken(token);
  return parsed === null ? null : fromAnyId(parsed.id);
}

export async function authenticateBot(token: string): Promise<AuthenticatedBot | null> {
  if (!env.BOTS_ENABLED) return null;
  const applicationId = applicationIdOfToken(token);
  if (applicationId === null) return null;

  const [row] = await db
    .select({
      flags: schema.applications.flags,
      ownerId: schema.applications.ownerId,
      suspendedAt: schema.applications.suspendedAt,
      suspensionReason: schema.applications.suspensionReason,
      deletedAt: schema.applications.deletedAt,
      tokenHash: schema.applicationTokens.tokenHash,
      lastUsedAt: schema.applicationTokens.lastUsedAt,
      developer: schema.botDevelopers.userId,
      user: schema.users,
    })
    .from(schema.applications)
    .innerJoin(
      schema.applicationTokens,
      eq(schema.applicationTokens.applicationId, schema.applications.id),
    )
    .innerJoin(schema.users, eq(schema.users.id, schema.applications.id))
    .leftJoin(schema.botDevelopers, eq(schema.botDevelopers.userId, schema.applications.ownerId))
    .where(eq(schema.applications.id, applicationId))
    .limit(1);

  if (!row) return null;
  if (!sameBotTokenHash(row.tokenHash, hashBotToken(token))) return null;
  if (row.deletedAt !== null || row.developer === null) return null;
  if (row.user.deletedAt !== null || !row.user.bot) return null;
  if (row.suspendedAt !== null) {
    if (row.suspensionReason !== OWNER_BLOCKED_REASON) return null;
    // Stopped only by its owner's account: if that's over, it works again.
    const lifted = await liftOwnerBlockedApplications(db, row.ownerId);
    if (!lifted.includes(applicationId)) return null;
  } else if (await ownerKeepsBotsStopped(db, row.ownerId)) {
    return null;
  }

  if (row.lastUsedAt === null || Date.now() - row.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    // Not awaited: it's information for the portal, and the IDENTIFY doesn't wait for it. Only
    // if the hash is still the same one (a reset in between keeps its `null`).
    void db
      .update(schema.applicationTokens)
      .set({ lastUsedAt: new Date() })
      .where(
        and(
          eq(schema.applicationTokens.applicationId, applicationId),
          eq(schema.applicationTokens.tokenHash, row.tokenHash),
        ),
      )
      .catch(() => undefined);
  }

  return { applicationId, flags: row.flags, user: row.user };
}

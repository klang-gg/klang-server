/**
 * Whether whoever redeems a ticket can still come in (0.0.22, docs/09, gateway).
 *
 * The ticket lives 30 s in Valkey, and in that time its session can be signed out, the
 * account sanctioned or its deletion requested: before this, the gateway only deleted the
 * ticket on reading it (GETDEL) and let it in anyway. Now, on IDENTIFY and RESUME (never in
 * the fanout), it checks the Better Auth session and the account, in **one** round trip: the
 * session and the user by their primary keys, and the sanctions by `platform_sanctions_user_id_idx`,
 * at the same time.
 *
 * Connections that are already open are closed by events, not here: `SESSIONS_REVOKED`
 * (4012), `SANCTION_APPLIED` (4010) and `ACCOUNT_DELETED` (4011).
 */
import { and, eq, inArray, isNull, schema, type Database } from '@klang/db';
import { CloseCode } from '@klang/protocol';
import { preventsAccess } from '@klang/shared';

import { db } from './db.js';

/**
 * The same ceiling as the API's `activeSanction`, over only what can keep someone out: from
 * 0.0.22 warnings and content removals are never revoked and pile up, and among the 50 latest
 * unrevoked rows an old ban fell out of the window (docs/02, reading the table).
 */
const SANCTIONS_LIMIT = 50;

/**
 * Null if they can come in; otherwise, the code to close with, the same one an open
 * connection would get: a session that no longer exists (signed out, expired, or not this
 * user's), 4012; a ban or suspension in force, 4010; an account deleted or with its deletion
 * requested, 4011. Without a session id (a ticket from before it was stored, or a malformed
 * one) it doesn't come in either: 4004.
 *
 * `database` is the gateway's pool, or one of its connections when warming it up (`warm-up.ts`).
 */
export async function accountDenial(
  userId: bigint,
  authSessionId: string | null,
  now: Date = new Date(),
  database: Database = db,
): Promise<CloseCode | null> {
  if (authSessionId === null || !/^\d{1,20}$/.test(authSessionId)) return CloseCode.INVALID_TOKEN;

  const [[row], sanctions] = await Promise.all([
    database
      .select({
        sessionUserId: schema.sessions.userId,
        expiresAt: schema.sessions.expiresAt,
        deletedAt: schema.users.deletedAt,
        deletionScheduledFor: schema.users.deletionScheduledFor,
      })
      .from(schema.sessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
      .where(eq(schema.sessions.id, BigInt(authSessionId)))
      .limit(1),
    database
      .select({
        type: schema.platformSanctions.type,
        expiresAt: schema.platformSanctions.expiresAt,
        revokedAt: schema.platformSanctions.revokedAt,
      })
      .from(schema.platformSanctions)
      .where(
        and(
          eq(schema.platformSanctions.userId, userId),
          isNull(schema.platformSanctions.revokedAt),
          inArray(schema.platformSanctions.type, ['ban', 'suspension']),
        ),
      )
      .limit(SANCTIONS_LIMIT),
  ]);

  if (row?.sessionUserId !== userId || row.expiresAt <= now) return CloseCode.SESSION_REVOKED;
  if (row.deletedAt !== null || row.deletionScheduledFor !== null) return CloseCode.ACCOUNT_DELETED;
  if (sanctions.some((sanction) => preventsAccess(sanction, now))) {
    return CloseCode.ACCOUNT_SANCTIONED;
  }
  return null;
}

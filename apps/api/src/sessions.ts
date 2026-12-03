/**
 * Your account's open sessions (Settings › Security, docs/09): seeing and closing them.
 *
 * They're our routes and not Better Auth's (`list-sessions`, `revoke-session`…) for two
 * reasons: closing a session has to cut its gateway connections right away
 * (`SESSIONS_REVOKED`, docs/03), not just stop being valid on the next request; and the
 * list can't carry each session's `token`, which is the session itself.
 *
 * Only yours: every query goes by `user_id` besides the id, so someone else's session is,
 * for you, one that doesn't exist (404).
 */
import { and, desc, eq, gt, ne, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, OPEN_SESSIONS_MAX, parseUserAgent, type OpenSession } from '@klang/shared';

import { auth } from './auth.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToUser, revokeGatewayTickets } from './gateway.js';

/** An IPv4 arriving through a dual-stack socket comes as `::ffff:1.2.3.4`. */
function readableIp(ip: string | null): string | null {
  if (ip === null || ip === '') return null;
  return ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
}

/**
 * Your live (unexpired) sessions: this device's first and the rest from most recent to
 * oldest. It goes through `sessions_user_id_idx`.
 */
export async function openSessions(userId: bigint, currentSession: string): Promise<OpenSession[]> {
  const rows = await db
    .select({
      id: schema.sessions.id,
      createdAt: schema.sessions.createdAt,
      updatedAt: schema.sessions.updatedAt,
      ipAddress: schema.sessions.ipAddress,
      userAgent: schema.sessions.userAgent,
    })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), gt(schema.sessions.expiresAt, new Date())))
    .orderBy(desc(schema.sessions.updatedAt), desc(schema.sessions.id))
    .limit(OPEN_SESSIONS_MAX);

  const list = rows.map((row): OpenSession => ({
    id: row.id.toString(),
    current: row.id.toString() === currentSession,
    createdAt: row.createdAt.toISOString(),
    lastActiveAt: row.updatedAt.toISOString(),
    ipAddress: readableIp(row.ipAddress),
    ...parseUserAgent(row.userAgent),
  }));
  // Stable: the rest keep their order.
  return list.sort((a, b) => Number(b.current) - Number(a.current));
}

/**
 * Closes one of your sessions and cuts its gateway connections. If it's this device's,
 * it's signing out: it returns the cookies that delete it from the browser (Better Auth's
 * `sign-out` ones), so it doesn't keep a cookie that's no longer valid.
 */
export async function closeSession(
  userId: bigint,
  currentSession: string,
  sessionId: bigint,
  headers: Headers,
): Promise<readonly string[]> {
  const [closed] = await db
    .delete(schema.sessions)
    .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)))
    .returning({ id: schema.sessions.id });
  if (!closed) throw new ApiError(ErrorCode.UNKNOWN_SESSION, 404);
  await revokeGatewayTickets(userId, { sessionIds: [closed.id.toString()] });

  await publishToUser(userId, GatewayEvent.SESSIONS_REVOKED, {
    sessionIds: [closed.id.toString()],
  });

  if (closed.id.toString() !== currentSession) return [];
  // The row is gone: `sign-out` finds nothing to delete and only empties the cookies.
  const { headers: outHeaders } = await auth.api.signOut({ headers, returnHeaders: true });
  return outHeaders.getSetCookie();
}

/**
 * Closes all your sessions except this device's and cuts their connections, like changing
 * the password closing the others (credentials.ts).
 */
export async function closeOtherSessions(userId: bigint, currentSession: string): Promise<void> {
  const closed = await db
    .delete(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), ne(schema.sessions.id, BigInt(currentSession))))
    .returning({ id: schema.sessions.id });
  if (closed.length === 0) return;
  await revokeGatewayTickets(userId, { keepSessionId: currentSession });
  await publishToUser(userId, GatewayEvent.SESSIONS_REVOKED, { keepSessionId: currentSession });
}

/**
 * The platform staff (phase 6): who they are, what they can do, and what gets recorded.
 *
 * Everything in \`/api/admin/v1\` goes through \`requireStaff\`: you need to be in
 * \`staff_members\` **and** have 2FA on (except to see who you are and turn it on). And
 * everything the staff does —above all each access to content— stays in
 * \`staff_audit_logs\`, which the database doesn't let anyone change or delete (docs/02).
 */
import { eq, inArray, schema } from '@klang/db';
import { ErrorCode, generate, type AdminPerson, type StaffRole } from '@klang/shared';
import type { FastifyRequest } from 'fastify';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { requireSession } from './session.js';

export interface StaffSession {
  readonly userId: bigint;
  readonly sessionId: string;
  readonly role: StaffRole;
  readonly twoFactorEnabled: boolean;
}

/**
 * Nobody decides about the staff nor looks into their social graph from the panel: first the
 * role is removed. Every route that acts on an account checks it (docs/09, the panel).
 */
export async function assertNotStaff(userId: bigint): Promise<void> {
  const [onStaff] = await db
    .select({ userId: schema.staffMembers.userId })
    .from(schema.staffMembers)
    .where(eq(schema.staffMembers.userId, userId))
    .limit(1);
  if (onStaff) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
}

/**
 * Staff, or 403. \`admin\` requires that role; \`sin2fa\` lets through whoever hasn't
 * turned on 2FA yet (only to see who they are and turn it on).
 */
export async function requireStaff(
  request: FastifyRequest,
  options: { readonly admin?: boolean; readonly allowWithout2fa?: boolean } = {},
): Promise<StaffSession> {
  // The panel opens with its cookie only, never with a native app's token (docs/19 §5): the
  // panel doesn't use one, and a token taken from a phone doesn't open it.
  if (request.headers.authorization !== undefined) {
    throw new ApiError(ErrorCode.UNAUTHENTICATED, 401);
  }
  const session = await requireSession(request);
  const [row] = await db
    .select({ role: schema.staffMembers.role, twoFactorEnabled: schema.users.twoFactorEnabled })
    .from(schema.staffMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.staffMembers.userId))
    .where(eq(schema.staffMembers.userId, session.userId))
    .limit(1);

  if (!row) throw new ApiError(ErrorCode.NOT_STAFF, 403);
  if (!row.twoFactorEnabled && options.allowWithout2fa !== true) {
    throw new ApiError(ErrorCode.TWO_FACTOR_REQUIRED, 403);
  }
  // Having 2FA on isn't enough: **this session** has to have passed the code (docs/09, 2FA).
  // One opened before turning it on, or without asking for it, signs in again with the code.
  // Not even `allowWithout2fa` lets it through: that one is only for setting 2FA up.
  if (row.twoFactorEnabled && !session.twoFactorVerified) {
    throw new ApiError(ErrorCode.TWO_FACTOR_SESSION_REQUIRED, 403);
  }
  if (options.admin === true && row.role !== 'admin') {
    throw new ApiError(ErrorCode.NOT_STAFF, 403);
  }
  return {
    userId: session.userId,
    sessionId: session.sessionId,
    role: row.role,
    twoFactorEnabled: row.twoFactorEnabled,
  };
}

export type StaffAction = (typeof schema.staffAction.enumValues)[number];

/**
 * A user as the admin panel shows them: who they are, nothing more. A bot (0.0.25) says so, when
 * the row brings the column: the panel tags it and links its application.
 */
export function toAdminUser(
  row: Pick<typeof schema.users.$inferSelect, 'id' | 'username' | 'displayName' | 'avatarUrl'> &
    Partial<Pick<typeof schema.users.$inferSelect, 'bot'>>,
): AdminPerson {
  return {
    id: row.id.toString(),
    username: row.username,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    ...(row.bot === true ? { bot: true as const } : {}),
  };
}

/** The users of some ids, in one trip. */
export async function adminUsers(
  ids: readonly (bigint | null)[],
): Promise<Map<string, AdminPerson>> {
  const unique = [...new Set(ids.filter((id): id is bigint => id !== null))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.users.id,
      username: schema.users.username,
      displayName: schema.users.displayName,
      avatarUrl: schema.users.avatarUrl,
      bot: schema.users.bot,
    })
    .from(schema.users)
    .where(inArray(schema.users.id, unique))
    .limit(unique.length);
  return new Map(rows.map((f) => [f.id.toString(), toAdminUser(f)]));
}

/** Records something in the staff audit log. It's never changed or deleted. */
export async function recordStaffAction(input: {
  readonly staffId: bigint;
  readonly action: StaffAction;
  readonly targetType?: string | undefined;
  readonly targetId?: bigint | undefined;
  readonly reason?: string | undefined;
  readonly details?: Record<string, unknown> | undefined;
}): Promise<void> {
  await db.insert(schema.staffAuditLogs).values({
    id: generate(),
    staffId: input.staffId,
    action: input.action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    reason: input.reason ?? null,
    details: input.details ?? null,
  });
}

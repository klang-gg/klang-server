/**
 * The owner's decisions reach their bots (U20, decided on 16 November 2026; docs/02, the owner's
 * decisions and their bots). While the owner's own account is stopped (a ban, a suspension in
 * force, or the deletion of the account requested), their applications are suspended with
 * `owner_blocked`; once nothing stops it, those suspensions (and only those) are lifted.
 *
 * Here and not in the API because the bot gateway needs it too: a suspension runs out on its
 * own (`expires_at`), and no job notices it. Whoever finds an `owner_blocked` application
 * (a bot authenticating, its owner opening the portal, the staff's panel) asks whether it's
 * still the case, and lifts it if not. The same rule as the account state (docs/02, limiting
 * features): expiry is looked at when read.
 */
import { BETA_REMOVED_REASON, OWNER_BLOCKED_REASON } from '@klang/shared';
import { and, eq, gt, isNull, or } from 'drizzle-orm';

import type { Database } from './client.js';

import { schema } from './index.js';

/** The database or a transaction of it: both read and write the same way here. */
type Executor = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Whether the owner's account keeps their bots stopped: deleted, its deletion requested, or a
 * ban or a suspension in force (`preventsAccess`, in the query). By the users' primary key and
 * `platform_sanctions_user_id_idx`, both at once (Klang 0.0.27: a bot's `IDENTIFY` waited for one and
 * then the other).
 */
export async function ownerKeepsBotsStopped(
  executor: Executor,
  ownerId: bigint,
  now: Date = new Date(),
): Promise<boolean> {
  const [[owner], [blocking]] = await Promise.all([
    executor
      .select({
        deletedAt: schema.users.deletedAt,
        deletionScheduledFor: schema.users.deletionScheduledFor,
      })
      .from(schema.users)
      .where(eq(schema.users.id, ownerId))
      .limit(1),
    executor
      .select({ id: schema.platformSanctions.id })
      .from(schema.platformSanctions)
      .where(
        and(
          eq(schema.platformSanctions.userId, ownerId),
          isNull(schema.platformSanctions.revokedAt),
          or(
            eq(schema.platformSanctions.type, 'ban'),
            and(
              eq(schema.platformSanctions.type, 'suspension'),
              gt(schema.platformSanctions.expiresAt, now),
            ),
          ),
        ),
      )
      .limit(1),
  ]);
  if (owner?.deletedAt !== null || owner.deletionScheduledFor !== null) return true;
  return blocking !== undefined;
}

/**
 * Suspends the owner's live applications that aren't suspended yet with `owner_blocked`, and
 * returns their ids (whoever calls it cuts their tokens after the commit). One suspended for
 * another reason keeps it: the staff's decision, or leaving the beta.
 */
export async function suspendApplicationsOfOwner(
  executor: Executor,
  ownerId: bigint,
  now: Date = new Date(),
): Promise<bigint[]> {
  const rows = await executor
    .update(schema.applications)
    .set({ suspendedAt: now, suspensionReason: OWNER_BLOCKED_REASON })
    .where(
      and(
        eq(schema.applications.ownerId, ownerId),
        isNull(schema.applications.deletedAt),
        isNull(schema.applications.suspendedAt),
      ),
    )
    .returning({ id: schema.applications.id });
  return rows.map((row) => row.id);
}

/**
 * What an application stopped by its owner becomes once the owner is free again: live, or
 * `beta_removed` if the owner left the beta meanwhile (coming back lifts that). While the owner
 * is still stopped, `owner_blocked`.
 */
export async function ownerSuspensionOf(
  executor: Executor,
  ownerId: bigint,
): Promise<typeof OWNER_BLOCKED_REASON | typeof BETA_REMOVED_REASON | null> {
  if (await ownerKeepsBotsStopped(executor, ownerId)) return OWNER_BLOCKED_REASON;
  const [developer] = await executor
    .select({ userId: schema.botDevelopers.userId })
    .from(schema.botDevelopers)
    .where(eq(schema.botDevelopers.userId, ownerId))
    .limit(1);
  return developer === undefined ? BETA_REMOVED_REASON : null;
}

/**
 * Lifts the `owner_blocked` suspensions of an owner's applications if nothing stops the owner
 * any more, in one transaction. Returns the ids that work again (none if the owner is still
 * stopped, or if they left the beta: those stay as `beta_removed`). The token never changed:
 * the same one works again.
 */
export async function liftOwnerBlockedApplications(
  db: Database,
  ownerId: bigint,
): Promise<bigint[]> {
  return db.transaction(async (tx) => {
    const next = await ownerSuspensionOf(tx, ownerId);
    if (next === OWNER_BLOCKED_REASON) return [];
    const rows = await tx
      .update(schema.applications)
      .set(
        next === null
          ? { suspendedAt: null, suspensionReason: null }
          : { suspensionReason: BETA_REMOVED_REASON },
      )
      .where(
        and(
          eq(schema.applications.ownerId, ownerId),
          eq(schema.applications.suspensionReason, OWNER_BLOCKED_REASON),
        ),
      )
      .returning({ id: schema.applications.id });
    return next === null ? rows.map((row) => row.id) : [];
  });
}

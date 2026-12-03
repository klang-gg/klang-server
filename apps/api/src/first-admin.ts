/**
 * The first admin of a self-hosted install's staff panel (0.0.30, docs/14), for the
 * `create-admin` CLI (cli/create-admin.ts).
 *
 * Nobody can grant a staff role from the panel before there's an admin, so the first one comes
 * from the command line. The account is an ordinary registered one, with a password: staff need
 * two-factor authentication, and setting it up in the panel asks for the password. Without 2FA
 * the panel shows only its setup, and every admin route refuses (staff.ts).
 *
 * Only the **first** one: with an admin already there it refuses, and the rest are granted from
 * the panel (Staff), where the grant is logged with who gave it.
 */
import { and, eq, or, schema } from '@klang/db';

import type { db as apiDb } from './db.js';

type Queryable = Pick<typeof apiDb, 'select' | 'insert'>;

export type FirstAdminResult =
  | { readonly ok: true; readonly username: string; readonly twoFactorEnabled: boolean }
  | {
      readonly ok: false;
      readonly reason: 'admin-exists' | 'not-found' | 'anonymous' | 'no-password';
    };

export async function createFirstAdmin(db: Queryable, who: string): Promise<FirstAdminResult> {
  const [existing] = await db
    .select({ userId: schema.staffMembers.userId })
    .from(schema.staffMembers)
    .where(eq(schema.staffMembers.role, 'admin'))
    .limit(1);
  if (existing) return { ok: false, reason: 'admin-exists' };

  const [user] = await db
    .select({
      id: schema.users.id,
      username: schema.users.username,
      isAnonymous: schema.users.isAnonymous,
      twoFactorEnabled: schema.users.twoFactorEnabled,
    })
    .from(schema.users)
    .where(or(eq(schema.users.username, who), eq(schema.users.email, who)))
    .limit(1);
  if (!user) return { ok: false, reason: 'not-found' };
  if (user.isAnonymous) return { ok: false, reason: 'anonymous' };

  const [credential] = await db
    .select({ id: schema.accounts.id })
    .from(schema.accounts)
    .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.providerId, 'credential')))
    .limit(1);
  if (!credential) return { ok: false, reason: 'no-password' };

  // `created_by` NULL: the first one, given from the command line (docs/02).
  await db
    .insert(schema.staffMembers)
    .values({ userId: user.id, role: 'admin' })
    .onConflictDoUpdate({ target: schema.staffMembers.userId, set: { role: 'admin' } });
  return { ok: true, username: user.username, twoFactorEnabled: user.twoFactorEnabled };
}

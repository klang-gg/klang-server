/**
 * Relationship queries that need the table twice (Klang 0.0.28). They live here because the
 * table alias is Drizzle's (`alias`), which the apps don't import.
 */
import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Database } from './client.js';

import { schema } from './index.js';

/**
 * Whether `a` and `b` have a friend in common ("Who can send you friend requests: friends of
 * friends", R1; docs/02, "Perfil y privacidad"): `a`'s friends (`relationships_user_type_created_idx`,
 * `(user_id, type)`) joined to each one's row towards `b` by its primary key `(user_id, target_id)`.
 * One query, `LIMIT 1`: the first friend in common is enough.
 */
export async function haveMutualFriend(db: Database, a: bigint, b: bigint): Promise<boolean> {
  const mine = schema.relationships;
  const theirs = alias(schema.relationships, 'theirs');
  const [row] = await db
    .select({ id: mine.targetId })
    .from(mine)
    .innerJoin(
      theirs,
      and(eq(theirs.userId, mine.targetId), eq(theirs.targetId, b), eq(theirs.type, 'friend')),
    )
    .where(and(eq(mine.userId, a), eq(mine.type, 'friend')))
    .limit(1);
  return row !== undefined;
}

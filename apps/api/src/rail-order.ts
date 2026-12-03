/**
 * Each user's rail order (docs/02, `guild_members.rail_position`).
 *
 * It's theirs and nobody else's: there's no permission to check, only that every server in
 * the list is one they're in. Whatever isn't gets ignored instead of failing: a server you
 * were just kicked from while dragging shouldn't throw away the order of the rest.
 */
import { and, eq, schema } from '@klang/db';
import { MAX_SERVERS_PER_USER } from '@klang/shared';

import { db } from './db.js';

/**
 * What each row should end up with: the position in the list for those in it and NULL for
 * the rest (they go to the top, like one just joined). Pure, to test it without a
 * database. Returns only the rows that change and the order as it ends up.
 */
export function railOrderChanges(
  current: readonly { readonly guildId: string; readonly railPosition: number | null }[],
  requested: readonly string[],
): {
  readonly changes: readonly { readonly guildId: string; readonly railPosition: number | null }[];
  readonly order: readonly string[];
} {
  const mine = new Set(current.map((row) => row.guildId));
  const order = requested.filter((id) => mine.has(id));
  const position = new Map(order.map((id, index) => [id, index]));
  const changes = current.flatMap((row) => {
    const next = position.get(row.guildId) ?? null;
    return next === row.railPosition ? [] : [{ guildId: row.guildId, railPosition: next }];
  });
  return { changes, order };
}

/**
 * Saves the order and returns the one that ended up (without the ones that aren't theirs).
 *
 * One row per server that changes, all in one transaction: moving one around is two or
 * three rows, and whoever looks from another tab never sees two in the same slot.
 */
export async function saveRailOrder(
  userId: bigint,
  guildIds: readonly string[],
): Promise<readonly string[]> {
  // By the `(user_id)` index, and only servers: DMs and groups don't go in the rail.
  const current = await db
    .select({
      guildId: schema.guildMembers.guildId,
      railPosition: schema.guildMembers.railPosition,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.userId, userId), eq(schema.guilds.type, 'server')))
    .limit(MAX_SERVERS_PER_USER);

  const { changes, order } = railOrderChanges(
    current.map((row) => ({ guildId: row.guildId.toString(), railPosition: row.railPosition })),
    guildIds,
  );

  if (changes.length > 0) {
    await db.transaction(async (tx) => {
      for (const change of changes) {
        await tx
          .update(schema.guildMembers)
          .set({ railPosition: change.railPosition })
          .where(
            and(
              eq(schema.guildMembers.guildId, BigInt(change.guildId)),
              eq(schema.guildMembers.userId, userId),
            ),
          );
      }
    });
  }
  return order;
}

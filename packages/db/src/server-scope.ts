/**
 * Which servers to load (`loadServers`, `loadMemberRecords`, `followedThreadsOf`): a list of
 * ids, or "the servers this person is in" (Klang 0.0.27, docs/01, "Medir el READY").
 *
 * The second goes to Postgres as a subquery, the same one as `serverIdsOf` (same servers,
 * same order, same cap), and not as a list read first. It's what lets the `READY` ask for
 * someone's servers and everything inside them in **one** round trip instead of three in a
 * row. And the statement is the same whatever the number of servers (only the person's id
 * changes): a list of 12 ids and one of 13 are two different prepared statements, and the first
 * time each one is used on a connection it costs another round trip.
 */
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

import type { Database } from './client.js';

import { schema } from './index.js';

/** Cap of servers per person in `READY`. Above it, they're loaded on demand. */
export const SERVERS_PER_USER_LIMIT = 100;

export type ServerScope = readonly bigint[] | { readonly memberOf: bigint };

/**
 * A person's servers (not DMs or groups), in their rail order, as a query not yet run.
 *
 * First the ones they haven't placed yet (`rail_position` NULL: just joined), newest first,
 * and then the placed ones, top to bottom (docs/02). It goes through the `(user_id)` index:
 * it's a hundred rows at most and the ordering is done in memory.
 */
export function serverIdsQuery(db: Database, userId: bigint) {
  return db
    .select({ id: schema.guilds.id })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.userId, userId), eq(schema.guilds.type, 'server')))
    .orderBy(
      // A SQL fragment only for `NULLS FIRST`: Drizzle has no way to say it, and in Postgres a
      // NULL goes last in an ascending order.
      sql`${schema.guildMembers.railPosition} asc nulls first`,
      desc(schema.guildMembers.joinedAt),
      // The id last: a total order, so the subquery picks the same hundred every time.
      desc(schema.guildMembers.guildId),
    )
    .limit(SERVERS_PER_USER_LIMIT);
}

/** How many servers a scope can hold at most: what the `LIMIT`s are sized with. */
export function scopeSize(scope: ServerScope): number {
  return 'memberOf' in scope ? SERVERS_PER_USER_LIMIT : scope.length;
}

/** `column IN (…)` for a scope: the list, or the person's servers as a subquery. */
export function inServerScope(db: Database, column: PgColumn, scope: ServerScope): SQL {
  return 'memberOf' in scope
    ? inArray(column, serverIdsQuery(db, scope.memberOf))
    : inArray(column, [...scope]);
}

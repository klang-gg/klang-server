/**
 * Maintenance of the `messages` partitions.
 *
 * Next month's has to be created **in advance**: if day 1 comes and it doesn't exist, every
 * INSERT fails with "no partition of relation found for row", and that's a total chat outage
 * at midnight. That's why it runs with a margin, from three places: the migration (every
 * deploy's preDeploy, migrate.ts), the API once a day (apps/api/src/partitions.ts) and by hand
 * (`pnpm --filter @klang/db partitions`).
 *
 * A month before the current one is only needed by whoever writes messages with old ids: the
 * seed (its messages go back a week) and the tests that write history (the stats backfill). The
 * migration creates the previous month too, so a database created on the 1st has them.
 */
import type { Sql } from 'postgres';

/** How many months ahead are left created. Two are plenty and cost nothing. */
export const MONTHS_AHEAD = 2;

/**
 * How long each creation waits for its lock. Creating a partition takes an ACCESS EXCLUSIVE
 * lock on `messages` (CREATE TABLE … PARTITION OF), and a waiting ACCESS EXCLUSIVE queues every
 * read and write of the table behind it: better to give up and retry later (with two months of
 * margin there are dozens of retries before it matters). One that already exists takes no lock.
 */
const LOCK_TIMEOUT = '2s';

export interface PartitionOptions {
  /** How many months before the current one (0: from the current one). */
  readonly monthsBack?: number;
  readonly monthsAhead?: number;
}

export interface PartitionResult {
  /** The partitions that exist now for those months (created now or before). */
  readonly created: readonly string[];
}

/** How many calendar months (UTC) `from` is before `to`: 0 in the same month. */
export function monthsBefore(from: Date, to: Date): number {
  return Math.max(
    0,
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth()),
  );
}

/**
 * It relies on the migration's `create_messages_partition` function, which is the one that
 * knows how to turn a month into snowflake bounds. Duplicating that calculation in JavaScript
 * would be having two truths for the same thing. Each month in its own short transaction, so a
 * lock is held only while its partition is created.
 */
export async function ensureMessagePartitions(
  sql: Sql,
  { monthsBack = 0, monthsAhead = MONTHS_AHEAD }: PartitionOptions = {},
): Promise<PartitionResult> {
  const created: string[] = [];

  for (let offset = -monthsBack; offset <= monthsAhead; offset++) {
    const name = await sql.begin(async (tx) => {
      // Raw SQL justified: a lock setting and a call to a maintenance function, not a domain
      // query; the query builder adds nothing here.
      await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
      // Without the "already exists, skipping" notice of every month that's there.
      await tx.unsafe(`SET LOCAL client_min_messages = warning`);
      const rows = await tx<{ create_messages_partition: string }[]>`
        SELECT create_messages_partition(
          (date_trunc('month', now() AT TIME ZONE 'UTC') + (${offset} || ' month')::interval)::date
        )
      `;
      return rows[0]?.create_messages_partition;
    });
    if (name) created.push(name);
  }

  return { created };
}

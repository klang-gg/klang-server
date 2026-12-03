import { fileURLToPath } from 'node:url';

import { migrate } from 'drizzle-orm/postgres-js/migrator';

import { createDatabase } from './client.js';
import { ensureMessagePartitions } from './partitions.js';
import { ensureMessageSearchIndexes } from './search-indexes.js';
import { ensureThreadIndexes } from './thread-indexes.js';

/**
 * The **direct** URL to Postgres if there is one (`DATABASE_DIRECT_URL`; docs/10): in
 * production the app goes through PgBouncer in transaction mode (port 6432 of a managed
 * Postgres), which is
 * no place for long DDL or for a whole migration; the migration goes to 5432. Without it
 * (development, CI), the usual one.
 */
const direct = process.env['DATABASE_DIRECT_URL']?.trim();
const url = direct === undefined || direct === '' ? process.env['DATABASE_URL'] : direct;
if (!url) {
  process.stderr.write('\nDATABASE_URL: missing and required to migrate.\n\n');
  process.exit(1);
}

const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));
const { sql, db } = createDatabase(url, { max: 1 });

try {
  await migrate(db, { migrationsFolder });
  console.log('Migrations applied.');

  // The threads' indexes on `channels` (migration 0069): out of the migrations' transaction,
  // concurrently (thread-indexes.ts). Unlike the partitions, a failure stops the deploy: the
  // schema is already in place and additive, so the running version goes on; deploying again
  // finishes the job.
  const indexes = await ensureThreadIndexes(sql);
  if (indexes.length > 0) console.log(`Thread indexes: ${indexes.join(', ')}`);

  // The search index of the v2 messages (migration 0078): concurrently, partition by partition,
  // out of the transaction (search-indexes.ts). Like the threads' ones, a failure stops the
  // deploy and deploying again finishes the job.
  const search = await ensureMessageSearchIndexes(sql);
  if (search.length > 0) console.log(`Search indexes: ${search.join(', ')}`);

  // The `messages` partitions, from last month to two ahead (partitions.ts): migration 0002
  // only created the month it ran in and the next one. Out of the migrations' transaction, each
  // month in its own. If one can't take its lock now, the deploy goes on: the API retries daily.
  try {
    const { created } = await ensureMessagePartitions(sql, { monthsBack: 1 });
    console.log(`Partitions up to date: ${created.join(', ')}`);
  } catch (error) {
    process.stderr.write(
      `\nThe messages partitions could not be checked now (the API retries daily): ${String(error)}\n\n`,
    );
  }
} finally {
  await sql.end();
}

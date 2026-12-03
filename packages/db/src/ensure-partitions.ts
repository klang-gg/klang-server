/**
 * Cron script that keeps the `messages` partitions ahead.
 *
 *   pnpm --filter @klang/db run partitions
 */
import { createDatabase } from './client.js';
import { ensureMessagePartitions } from './partitions.js';

const url = process.env['DATABASE_URL'];
if (!url) {
  process.stderr.write('\nDATABASE_URL: missing and required.\n\n');
  process.exit(1);
}

const { sql } = createDatabase(url, { max: 1 });

try {
  const { created } = await ensureMessagePartitions(sql);
  console.log(`Partitions up to date: ${created.join(', ')}`);
} finally {
  await sql.end();
}

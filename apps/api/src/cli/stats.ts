/**
 * Server stats by hand (docs/02, stats).
 *
 *   pnpm --filter @klang/api stats flush
 *     Moves to Postgres right now whatever is in the counters (the API does it by itself
 *     every minute).
 *
 *   pnpm --filter @klang/api stats backfill [--server <id>]… [--days 90]
 *     Counts what happened before there were stats: messages per day, channel and author
 *     (and per hour the last 90 days) and joins of whoever is still inside, up to
 *     yesterday. It can be run as many times as needed: it leaves the same. It doesn't run
 *     when the API starts.
 */
import { DAILY_RETENTION_DAYS } from '@klang/shared';

import { backfill } from '../stats/backfill.js';
import { flushWithLock } from '../stats/jobs.js';

const [command, ...rest] = process.argv.slice(2);

function valuesOf(flag: string): string[] {
  return rest.flatMap((value, i) => (rest[i - 1] === flag ? [value] : []));
}

if (command === 'flush') {
  const flushed = await flushWithLock();
  console.log(
    flushed === null
      ? 'Another instance is flushing right now: no need.'
      : `Flushed: ${String(flushed.keys)} buckets, ${String(flushed.rows)} rows.`,
  );
  process.exit(0);
}

if (command === 'backfill') {
  const guilds = valuesOf('--server').filter((id) => /^\d{1,20}$/.test(id));
  const days = Number(valuesOf('--days')[0] ?? 90);
  if (!Number.isInteger(days) || days < 1 || days > DAILY_RETENTION_DAYS) {
    console.error(`--days goes from 1 to ${String(DAILY_RETENTION_DAYS)}.`);
    process.exit(1);
  }
  const done = await backfill({
    servers: guilds.length > 0 ? guilds.map((id) => BigInt(id)) : undefined,
    days,
    onProgress: (n) => {
      if (n % 100 === 0) console.log(`  ${String(n)} servers…`);
    },
  });
  console.log(
    `Backfilled: ${String(done.servers)} servers, ${String(done.channels)} channels, ${String(days)} days.`,
  );
  process.exit(0);
}

console.error('Usage: stats flush | stats backfill [--server <id>]… [--days 90]');
process.exit(1);

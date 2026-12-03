/**
 * The `messages` partitions, kept two months ahead (packages/db/src/partitions.ts; docs/02,
 * messages). Without the next month's, every message from day 1 on fails: a total chat outage at
 * midnight. Each deploy's migration creates them too, but a month without a deploy would be
 * enough to run out, so every six hours, in a single API instance. Those that exist take no lock.
 */
import { ensureMessagePartitions } from '@klang/db';
import { generate } from '@klang/shared';

import { sql } from './db.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

const EVERY_MS = 6 * 60 * 60 * 1000;
const LOCK = 'messages:partitions:lock';

export function scheduleMessagePartitions(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
    if (taken !== 'OK') return;
    const { created } = await ensureMessagePartitions(sql);
    logger.debug({ partitions: created }, 'messages partitions checked');
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      // Two months of margin: the next pass retries. Sentry sees it if it keeps failing.
      logger.error({ err: error }, 'failed to create the messages partitions ahead');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}

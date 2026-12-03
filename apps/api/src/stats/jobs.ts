/**
 * What the API does in the background for the statistics (docs/02, stats): every
 * minute it samples voice (and every ten, online and games) and flushes the buckets to
 * Postgres; and every hour it deletes what's expired. Each thing, in a single instance at a
 * time.
 */
import { randomUUID } from 'node:crypto';

import { logger } from '../logger.js';
import { valkey } from '../valkey.js';

import { deleteExpired, flush, type FlushResult } from './flush.js';
import { sampleOnline, sampleVoice } from './sampling.js';

const EVERY_MS = 60_000;
const FLUSH_LOCK = 'stats:flush:lock';
const SWEEP_LOCK = 'stats:sweep:lock';
/** When the last good flush finished: "updated X ago" comes from here if it were needed. */
export const LAST_FLUSH_KEY = 'stats:flush:last';

/** There's new data in Postgres: what each query computed and stored is no longer valid. */
export async function markFlushed(): Promise<void> {
  await valkey.set(LAST_FLUSH_KEY, Date.now().toString());
}

/**
 * The part of a query's cache key that changes with every flush. A 0.0.21 API running while
 * 0.0.22 deploys writes this mark too (and its 0.0.20 name, which nobody reads anymore).
 */
export async function lastFlushMark(): Promise<string> {
  return (await valkey.get(LAST_FLUSH_KEY)) ?? '0';
}

const RELEASE_IF_MINE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/**
 * Flushes if nobody else is doing it. Returns what was flushed, or `null` if there was
 * another one. The every-minute task and the `stats flush` command use it (and the
 * tests).
 */
export async function flushWithLock(): Promise<FlushResult | null> {
  const mine = randomUUID();
  const taken = await valkey.set(FLUSH_LOCK, mine, 'PX', 55_000, 'NX');
  if (taken !== 'OK') return null;
  try {
    const flushed = await flush();
    await markFlushed();
    return flushed;
  } finally {
    await valkey.eval(RELEASE_IF_MINE, 1, FLUSH_LOCK, mine);
  }
}

async function pass(): Promise<void> {
  const now = Date.now();
  // First look and then flush: what's in this sample already goes out in this flush.
  await sampleVoice(now);
  await sampleOnline(now);
  await flushWithLock();

  const sweep = await valkey.set(SWEEP_LOCK, '1', 'PX', 60 * 60_000 - 5_000, 'NX');
  if (sweep === 'OK') {
    const deleted = await deleteExpired(now);
    if (deleted > 0) logger.info({ deleted }, 'expired statistics deleted');
  }
}

/** Every minute, while the API lives. */
export function scheduleStats(): () => void {
  let running = false;
  const launch = (): void => {
    // A slow pass doesn't pile up with the next one.
    if (running) return;
    running = true;
    pass()
      .catch((error: unknown) => {
        logger.error({ err: error }, 'the statistics pass failed');
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(launch, EVERY_MS);
  timer.unref();
  launch();
  return () => {
    clearInterval(timer);
  };
}

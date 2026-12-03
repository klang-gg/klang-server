/**
 * The backfill of what came before, by itself (docs/02, backfill): the first
 * time someone opens a server's statistics, the API counts its last 90 days in the
 * background (the same as `stats backfill --server <id>`), records it in
 * `stats_guilds.backfilled_at` and tells whoever has them open to ask for their numbers
 * again. Nobody has to run anything by hand, not when deploying either.
 *
 * - **Once**: with `backfilled_at` set it isn't launched again. If it's cut off (the
 *   instance goes down halfway), it stays null and is launched the next time they're opened.
 * - **One instance**: a Valkey lock per server (`SET NX`, 15 minutes), and in the same
 *   instance, an in-memory set so as not to ask for the lock twice.
 * - **No double counting**: the backfill goes up to yesterday included (today is handled by
 *   the counter) and writes with `GREATEST`, like the flush: with what the live counter
 *   already counted, the greater of the two totals of the same bucket stays, never the sum.
 */
import { randomUUID } from 'node:crypto';

import { and, eq, isNull, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';

import { db } from '../db.js';
import { publishToGuild } from '../gateway.js';
import { logger } from '../logger.js';
import { valkey } from '../valkey.js';

import { backfillServer } from './backfill.js';
import { markFlushed } from './jobs.js';

/** The days counted backwards (the hours' ones: the heat map comes out whole). */
export const BACKFILL_DAYS = 90;
const LOCK_TTL_MS = 15 * 60_000;

export const backfillLockKey = (guildId: bigint): string => `stats:backfill:${guildId.toString()}`;

const RELEASE_IF_MINE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/** The ones this instance is backfilling right now. */
const running = new Map<string, Promise<BackfillResult>>();

/** The values are asserted by stats-auto-backfill.test.ts. */
export type BackfillResult = 'done' | 'already-done' | 'other-instance' | 'failed';

async function backfillWithLock(guildId: bigint): Promise<BackfillResult> {
  const key = backfillLockKey(guildId);
  const mine = randomUUID();
  const taken = await valkey.set(key, mine, 'PX', LOCK_TTL_MS, 'NX');
  if (taken !== 'OK') return 'other-instance';
  try {
    // With the lock in hand, again: another instance may have finished it just before.
    const [row] = await db
      .select({ backfilledAt: schema.statsGuilds.backfilledAt })
      .from(schema.statsGuilds)
      .where(eq(schema.statsGuilds.guildId, guildId))
      .limit(1);
    if (!row) return 'failed';
    if (row.backfilledAt !== null) return 'already-done';

    const start = Date.now();
    const channels = await backfillServer(guildId, BACKFILL_DAYS);
    await db
      .update(schema.statsGuilds)
      .set({ backfilledAt: new Date() })
      .where(and(eq(schema.statsGuilds.guildId, guildId), isNull(schema.statsGuilds.backfilledAt)));
    // There's new data in Postgres: what was computed and stored for a minute is no longer
    // valid (each query's key includes the last flush, query.ts).
    await markFlushed();
    logger.info(
      { guildId: guildId.toString(), channels, ms: Date.now() - start },
      'stats: past data backfilled',
    );
    try {
      await publishToGuild(guildId, GatewayEvent.STATS_DASHBOARDS_UPDATE, {
        guildId: guildId.toString(),
        shared: true,
        refreshed: true,
      });
    } catch (error) {
      // It's already in Postgres: they'll see it when returning to the tab or opening another panel.
      logger.warn({ err: error }, 'could not announce the statistics backfill');
    }
    return 'done';
  } catch (error) {
    logger.error({ err: error, guildId: guildId.toString() }, 'failed to backfill past data');
    return 'failed';
  } finally {
    await valkey.eval(RELEASE_IF_MINE, 1, key, mine).catch(() => undefined);
  }
}

/**
 * Backfills a server if nobody is doing it already. Doesn't throw: returns what happened
 * (the tests use it; the route doesn't wait for it).
 */
export function backfillIfNeeded(guildId: bigint): Promise<BackfillResult> {
  const id = guildId.toString();
  const existing = running.get(id);
  if (existing) return existing;
  const promise = backfillWithLock(guildId)
    .catch((error: unknown) => {
      logger.error({ err: error }, 'failed to backfill past data');
      return 'failed' as const;
    })
    .finally(() => {
      running.delete(id);
    });
  running.set(id, promise);
  return promise;
}

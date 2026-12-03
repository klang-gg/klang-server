/**
 * The statistics flush: from the Valkey buckets to Postgres, in batches (docs/02,
 * stats).
 *
 * Valkey stores each bucket's **total**, not what's left to add, and Postgres keeps the
 * greater one (`GREATEST`): flushing the same bucket twice leaves the same thing. That way
 * a flush cut off halfway, or two that overlap, don't count double, and nothing needs to be
 * deleted from Valkey (the buckets expire by themselves).
 *
 * The dirty keys are moved at once to another set (`flushing`) before reading them: what's
 * added while flushing marks its key in `dirty` again and goes out in the next one. If a
 * flush dies halfway, what was left in `flushing` is merged with the new ones next time.
 *
 * A 0.0.21 API running while 0.0.22 deploys counts in the same buckets and flushes them the same
 * way (it also drains 0.0.20's `estad:*` names, which nobody writes anymore).
 */
import { lt, schema, sql } from '@klang/db';
import {
  DAILY_RETENTION_DAYS,
  HOURLY_RETENTION_DAYS,
  MAX_SERIES,
  addDays,
  utcDay,
  type StatSeries,
} from '@klang/shared';

import { db } from '../db.js';
import { valkey } from '../valkey.js';

import { DIRTY_KEY, FLUSHING_KEY, parseField, parseKey } from './keys.js';

/** Keys read in one round trip. */
const KEYS_PER_BATCH = 200;
/** Rows per `INSERT`. */
const ROWS_PER_INSERT = 500;

type DayRow = typeof schema.statsDaily.$inferInsert;
type HourRow = typeof schema.statsHourly.$inferInsert;

export interface FlushResult {
  readonly keys: number;
  readonly rows: number;
}

async function writeDays(rows: readonly DayRow[]): Promise<void> {
  const t = schema.statsDaily;
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    await db
      .insert(t)
      .values(rows.slice(i, i + ROWS_PER_INSERT))
      .onConflictDoUpdate({
        target: [t.guildId, t.series, t.day, t.targetId, t.userId],
        // The bucket's total only grows: the greater one is the right one (idempotent).
        set: { value: sql`greatest(${t.value}, excluded.value)` },
      });
  }
}

async function writeHours(rows: readonly HourRow[]): Promise<void> {
  const t = schema.statsHourly;
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    await db
      .insert(t)
      .values(rows.slice(i, i + ROWS_PER_INSERT))
      .onConflictDoUpdate({
        target: [t.guildId, t.series, t.hour, t.targetId],
        set: { value: sql`greatest(${t.value}, excluded.value)` },
      });
  }
}

/** Adds a bucket's hash to `fields`: each value added up, or the greater one for a peak. */
function addInto(fields: Map<string, number>, values: unknown): void {
  if (!values || typeof values !== 'object') return;
  for (const [field, text] of Object.entries(values as Record<string, string>)) {
    const parsed = parseField(field);
    const value = Number(text);
    if (!parsed || !Number.isSafeInteger(value) || value <= 0) continue;
    const before = fields.get(field) ?? 0;
    const peak = MAX_SERIES.has(parsed.series as StatSeries);
    fields.set(field, peak ? Math.max(before, value) : before + value);
  }
}

/** Moves everything dirty to Postgres. Returns how many keys and rows. */
export async function flush(): Promise<FlushResult> {
  // At once: what's dirty moves to "flushing" (together with what one that was cut off left).
  await valkey.multi().sunionstore(FLUSHING_KEY, FLUSHING_KEY, DIRTY_KEY).del(DIRTY_KEY).exec();
  const keys = await valkey.smembers(FLUSHING_KEY);

  let rowCount = 0;
  for (let i = 0; i < keys.length; i += KEYS_PER_BATCH) {
    const batch = keys.slice(i, i + KEYS_PER_BATCH);
    const buckets = new Map<string, NonNullable<ReturnType<typeof parseKey>>>();
    for (const key of batch) {
      const bucket = parseKey(key);
      if (bucket) buckets.set(key, bucket);
    }
    const pipeline = valkey.pipeline();
    for (const key of buckets.keys()) pipeline.hgetall(key);
    const hashes = (await pipeline.exec()) ?? [];

    const days: DayRow[] = [];
    const hours: HourRow[] = [];
    [...buckets.values()].forEach((bucket, index) => {
      const fields = new Map<string, number>();
      const reply = hashes[index];
      if (reply && !reply[0]) addInto(fields, reply[1]);
      for (const [field, value] of fields) {
        const parsed = parseField(field);
        if (!parsed) continue;
        if (bucket.kind === 'day') {
          days.push({
            guildId: bucket.guildId,
            day: bucket.day,
            series: parsed.series,
            targetId: parsed.target,
            userId: parsed.user,
            value,
          });
        } else {
          hours.push({
            guildId: bucket.guildId,
            hour: bucket.hour,
            series: parsed.series,
            targetId: parsed.target,
            value,
          });
        }
      }
    });

    // If Postgres fails, the keys stay in "flushing" and go in the next one.
    await writeDays(days);
    await writeHours(hours);
    await valkey.srem(FLUSHING_KEY, ...batch);
    rowCount += days.length + hours.length;
  }

  return { keys: keys.length, rows: rowCount };
}

/**
 * What's no longer kept: the hours from more than 90 days ago and the days from more than
 * 760. It goes by date, with the BRIN; each hour there's only what has just expired.
 */
export async function deleteExpired(now = Date.now()): Promise<number> {
  const today = utcDay(now);
  const hoursCutoff = new Date(`${addDays(today, -(HOURLY_RETENTION_DAYS - 1))}T00:00:00Z`);
  const daysCutoff = addDays(today, -(DAILY_RETENTION_DAYS - 1));
  // Without `returning`: the first sweep after a stop could bring back thousands of rows.
  const hours = await db.delete(schema.statsHourly).where(lt(schema.statsHourly.hour, hoursCutoff));
  const days = await db.delete(schema.statsDaily).where(lt(schema.statsDaily.day, daysCutoff));
  return hours.count + days.count;
}

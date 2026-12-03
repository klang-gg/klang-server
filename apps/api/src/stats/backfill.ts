/**
 * Backfilling the statistics of what happened before they were counted (docs/02,
 * backfill): what can be cheaply obtained from what already exists.
 *
 * - Messages (and those with attachments) per day, channel and author; and per hour and
 *   channel the last 90 days. Channel by channel, by its `(channel_id, id)` index and with
 *   the id bounded by dates, so each query only touches those dates' partitions.
 * - Joins by `guild_members.joined_at` (only of those still inside).
 *
 * Up to **yesterday** included: today is handled by the counter. With `GREATEST`, like the
 * flush, so launching it twice leaves the same thing.
 *
 * Raw SQL justified throughout the file: they're `INSERT … SELECT … GROUP BY` with `ON
 * CONFLICT`, which Drizzle doesn't write, and the date comes from the snowflake itself
 * (`id >> 22`).
 */
import { and, asc, eq, gt, inArray, schema, sql, ne } from '@klang/db';
import {
  HOURLY_RETENTION_DAYS,
  EPOCH,
  STAT_SERIES,
  utcDay,
  fromTimestamp,
  addDays,
} from '@klang/shared';

import { db } from '../db.js';

/** A message's instant, taken from its id (docs/02, IDs). */
const INSTANT = sql.raw(`to_timestamp(((m.id >> 22) + ${String(EPOCH)}) / 1000.0)`);

export interface BackfillSummary {
  readonly servers: number;
  readonly channels: number;
}

/** A server: its text channels and its joins, from `days` ago up to yesterday. */
export async function backfillServer(
  guildId: bigint,
  days: number,
  now = Date.now(),
): Promise<number> {
  const today = utcDay(now);
  const fromDay = addDays(today, -days);
  const from = fromTimestamp(Date.parse(`${fromDay}T00:00:00Z`));
  const until = fromTimestamp(Date.parse(`${today}T00:00:00Z`));
  const fromHours = fromTimestamp(
    Date.parse(`${addDays(today, -Math.min(days, HOURLY_RETENTION_DAYS - 1))}T00:00:00Z`),
  );

  const channels = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, guildId),
        ne(schema.channels.type, 'thread'),
        eq(schema.channels.type, 'text'),
      ),
    )
    .limit(1000);

  for (const { id: channel } of channels) {
    const g = guildId.toString();
    const c = channel.toString();
    await db.execute(sql`
      insert into stats_daily (guild_id, day, series, target_id, user_id, value)
      select ${g}::bigint, (${INSTANT} at time zone 'UTC')::date, ${STAT_SERIES.messages}::smallint, ${c}::bigint,
             coalesce(m.author_id, 0), count(*)
      from messages m
      where m.channel_id = ${c}::bigint and m.id >= ${from.toString()}::bigint
        and m.id < ${until.toString()}::bigint and m.type in ('default', 'reply')
      group by 2, 5
      on conflict (guild_id, series, day, target_id, user_id)
      do update set value = greatest(stats_daily.value, excluded.value)
    `);
    await db.execute(sql`
      insert into stats_daily (guild_id, day, series, target_id, user_id, value)
      select ${g}::bigint, (${INSTANT} at time zone 'UTC')::date, ${STAT_SERIES.messagesWithAttachments}::smallint,
             ${c}::bigint, coalesce(m.author_id, 0), count(*)
      from messages m
      where m.channel_id = ${c}::bigint and m.id >= ${from.toString()}::bigint
        and m.id < ${until.toString()}::bigint and m.type in ('default', 'reply')
        and exists (select 1 from attachments a where a.message_id = m.id)
      group by 2, 5
      on conflict (guild_id, series, day, target_id, user_id)
      do update set value = greatest(stats_daily.value, excluded.value)
    `);
    await db.execute(sql`
      insert into stats_hourly (guild_id, hour, series, target_id, value)
      select ${g}::bigint, date_trunc('hour', ${INSTANT} at time zone 'UTC') at time zone 'UTC', ${STAT_SERIES.messages}::smallint, ${c}::bigint, count(*)
      from messages m
      where m.channel_id = ${c}::bigint and m.id >= ${fromHours.toString()}::bigint
        and m.id < ${until.toString()}::bigint and m.type in ('default', 'reply')
      group by 2
      on conflict (guild_id, series, hour, target_id)
      do update set value = greatest(stats_hourly.value, excluded.value)
    `);
  }

  // The joins of those still inside, per day and per hour.
  const g = guildId.toString();
  const fromDate = new Date(`${fromDay}T00:00:00Z`).toISOString();
  const fromHourDate = new Date(
    `${addDays(today, -Math.min(days, HOURLY_RETENTION_DAYS - 1))}T00:00:00Z`,
  ).toISOString();
  const untilDate = new Date(`${today}T00:00:00Z`).toISOString();
  await db.execute(sql`
    insert into stats_daily (guild_id, day, series, target_id, user_id, value)
    select ${g}::bigint, (joined_at at time zone 'UTC')::date, ${STAT_SERIES.joins}::smallint, 0, 0, count(*)
    from guild_members
    where guild_id = ${g}::bigint and joined_at >= ${fromDate}::timestamptz
      and joined_at < ${untilDate}::timestamptz
    group by 2
    on conflict (guild_id, series, day, target_id, user_id)
    do update set value = greatest(stats_daily.value, excluded.value)
  `);
  await db.execute(sql`
    insert into stats_hourly (guild_id, hour, series, target_id, value)
    select ${g}::bigint, date_trunc('hour', joined_at at time zone 'UTC') at time zone 'UTC', ${STAT_SERIES.joins}::smallint, 0, count(*)
    from guild_members
    where guild_id = ${g}::bigint and joined_at >= ${fromHourDate}::timestamptz
      and joined_at < ${untilDate}::timestamptz
    group by 2
    on conflict (guild_id, series, hour, target_id)
    do update set value = greatest(stats_hourly.value, excluded.value)
  `);
  return channels.length;
}

/** All servers (or the listed ones), a hundred at a time by cursor. */
export async function backfill(options: {
  readonly servers?: readonly bigint[] | undefined;
  readonly days: number;
  readonly onProgress?: ((done: number) => void) | undefined;
}): Promise<BackfillSummary> {
  let servers = 0;
  let channels = 0;
  let after = 0n;
  for (;;) {
    const batch = await db
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(
        and(
          eq(schema.guilds.type, 'server'),
          gt(schema.guilds.id, after),
          options.servers ? inArray(schema.guilds.id, [...options.servers]) : undefined,
        ),
      )
      .orderBy(asc(schema.guilds.id))
      .limit(100);
    for (const { id } of batch) {
      channels += await backfillServer(id, options.days);
      servers += 1;
      options.onProgress?.(servers);
    }
    const last = batch.at(-1);
    if (!last || batch.length < 100) break;
    after = last.id;
  }
  return { servers, channels };
}

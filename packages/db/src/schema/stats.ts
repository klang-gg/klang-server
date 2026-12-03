/**
 * Server statistics (docs/02, stats; October 2026).
 *
 * Only aggregates: what happens is counted in Valkey by buckets and a flush every minute
 * writes it here in batch (apps/api/src/stats). Never a row per message, and nothing
 * that grows without a cap: hours are kept 90 days and days, 760.
 */
import type { StatsRange, Widget } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { guilds } from './guilds.js';
import { users } from './users.js';

/**
 * One day (UTC) of a series, per channel (or game) and person. Zero is "none". No foreign key
 * to `guilds`, like `voice_usage`: what's flushed from a server that was just deleted can't
 * bring down the whole batch, and when the server is deleted its rows are deleted by hand.
 */
export const statsDaily = pgTable(
  'stats_daily',
  {
    guildId: snowflake().notNull(),
    day: date().notNull(),
    /**
     * `STAT_SERIES` from @klang/shared. Up to 0.0.21 also as `serie`, its 0.0.20 name: a
     * nullable leftover since migration 0063, dropped by 0067 (docs/17).
     */
    series: smallint().notNull(),
    targetId: snowflake()
      .notNull()
      .default(sql`0`),
    userId: snowflake()
      .notNull()
      .default(sql`0`),
    value: bigint({ mode: 'number' }).notNull(),
  },
  (table) => [
    // It's also the index of every query: a server, a series, some days.
    primaryKey({
      columns: [table.guildId, table.series, table.day, table.targetId, table.userId],
    }),
    // A person's rows, to export them and unlink them when their account is deleted (GDPR).
    index('stats_daily_user_idx')
      .on(table.userId, table.guildId)
      .where(sql`${table.userId} <> 0`),
    // BRIN: rows come in more or less in day order, so it takes almost no space and it's
    // enough for the sweep of the expired ones.
    index('stats_daily_day_brin').using('brin', table.day),
  ],
);

/** One hour of a series, per channel (no person): the heatmap and the hourly series. */
export const statsHourly = pgTable(
  'stats_hourly',
  {
    guildId: snowflake().notNull(),
    hour: timestamp({ withTimezone: true }).notNull(),
    /** As in `stats_daily`. */
    series: smallint().notNull(),
    targetId: snowflake()
      .notNull()
      .default(sql`0`),
    value: bigint({ mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.series, table.hour, table.targetId] }),
    index('stats_hourly_hour_brin').using('brin', table.hour),
  ],
);

/**
 * A stats dashboard: shared (`owner_id` null) or a person's. Its widgets go in jsonb,
 * validated with `widgetSchema` when saving and reading them.
 */
export const statsDashboards = pgTable(
  'stats_dashboards',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    ownerId: snowflake().references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    position: integer().notNull().default(0),
    widgets: jsonb().$type<Widget[]>().notNull(),
    range: jsonb().$type<StatsRange>().notNull(),
    compare: boolean().notNull().default(true),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // A server's shared ones and a person's ones in it, in their order.
    index('stats_dashboards_guild_owner_idx').on(table.guildId, table.ownerId, table.position),
    // The cascade when an account is deleted.
    index('stats_dashboards_owner_idx')
      .on(table.ownerId)
      .where(sql`${table.ownerId} IS NOT NULL`),
  ],
);

/**
 * One row per server that has opened its statistics at some point: whether it already has
 * its "Overview" dashboard (it isn't created again if deleted) and when someone last looked
 * at them, which is what decides whether online presence and games are measured (looking at
 * the presence of all its members costs).
 */
export const statsGuilds = pgTable(
  'stats_guilds',
  {
    guildId: snowflake()
      .primaryKey()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastViewedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * When the backfill of the earlier data finished (docs/02, backfill): null
     * while it hasn't been done. The API launches it by itself the first time they're opened.
     */
    backfilledAt: timestamp({ withTimezone: true }),
  },
  (table) => [index('stats_guilds_viewed_idx').on(table.lastViewedAt)],
);

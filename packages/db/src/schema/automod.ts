/**
 * Each server's AutoMod (docs/02, AutoMod; October 2026, migration 0033).
 *
 * It's read whole per server, to compile it and keep it in each API's memory
 * (apps/api/src/automod): not a single query on a message's path with a warm cache.
 */
import type { AutomodAction } from '@klang/shared';
import { boolean, index, jsonb, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { guilds } from './guilds.js';
import { users } from './users.js';

export const automodRuleType = pgEnum('automod_rule_type', [
  'keyword',
  'links',
  'invites',
  'mention_spam',
]);

export const automodRules = pgTable(
  'automod_rules',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    type: automodRuleType().notNull(),
    /** Turned off it's stored, but checks nothing. */
    enabled: boolean().notNull().default(true),
    /** Its type's settings (`parseAutomodConfig`, @klang/shared): validated when saving and reading. */
    config: jsonb().$type<Record<string, unknown>>().notNull(),
    /** What it does when it fires: block, warn in a channel (and, when merging branches, time out). */
    actions: jsonb().$type<AutomodAction[]>().notNull(),
    /** No FK (they're arrays): a deleted one stays without effect until it's saved again. */
    exemptRoleIds: snowflake().array().notNull().default([]),
    exemptChannelIds: snowflake().array().notNull().default([]),
    createdBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // The only way to read it: a server's rules, oldest first.
  (table) => [index('automod_rules_guild_id_idx').on(table.guildId, table.id)],
);

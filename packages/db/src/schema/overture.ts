/**
 * The Overture Pass (docs/02, Overture Pass; docs/06): the one-off founder plan, with 500
 * numbered seats that are never reused, and the gift codes it comes with.
 *
 * The payment provider is the source of truth for billing; this is our copy. It's written from
 * the provider's signed webhooks (Stripe since 0.0.29; Polar's `order.paid` and
 * `order.refunded` before) and from the owner's actions.
 */
import { OVERTURE_TOTAL_SEATS } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { guilds } from './guilds.js';
import { billingProvider, planGrants, subscriptionPlan } from './subscriptions.js';
import { users } from './users.js';

export const overtureStatus = pgEnum('overture_status', ['active', 'revoked']);
export const overtureRevokeReason = pgEnum('overture_revoke_reason', [
  'refund',
  'staff',
  'account_deleted',
]);

export const overturePasses = pgTable(
  'overture_passes',
  {
    /** From 1 to 500. Never reused: `overture_counter` hands it out. */
    number: smallint().primaryKey(),
    /** NULL if the account was purged: the number stays retired and the order, for the books. */
    userId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    provider: billingProvider().notNull().default('polar'),
    /**
     * The payment, unique: the pass's idempotency. Stripe's PaymentIntent (`pi_…`); Polar's
     * order, in the history.
     */
    providerPaymentId: text().notNull().unique(),
    providerCustomerId: text().notNull(),
    /** In cents of `currency`. */
    amount: integer().notNull(),
    currency: text().notNull(),
    status: overtureStatus().notNull().default('active'),
    purchasedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
    revokedReason: overtureRevokeReason(),
    showBadge: boolean().notNull().default(true),
    showOnFounders: boolean().notNull().default(false),
    /** The server with the lifetime Tier 1. */
    boostedGuildId: snowflake().references(() => guilds.id, { onDelete: 'set null' }),
    /** When it was chosen: it can be changed once every 30 days. */
    boostedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    check(
      'overture_passes_number',
      sql`${table.number} between 1 and ${sql.raw(String(OVERTURE_TOTAL_SEATS))}`,
    ),
    // One live pass per account.
    uniqueIndex('overture_passes_user_active_key')
      .on(table.userId)
      .where(sql`${table.status} = 'active'`),
    index('overture_passes_boosted_guild_idx')
      .on(table.boostedGuildId)
      .where(sql`${table.status} = 'active' and ${table.boostedGuildId} is not null`),
    index('overture_passes_founders_idx')
      .on(table.showOnFounders, table.number)
      .where(sql`${table.status} = 'active'`),
  ],
);

/** One row: the next free number. The `UPDATE … WHERE next_number <= 500` is the lock. */
export const overtureCounter = pgTable(
  'overture_counter',
  {
    id: smallint().primaryKey().default(1),
    nextNumber: smallint().notNull().default(1),
  },
  (table) => [check('overture_counter_single_row', sql`${table.id} = 1`)],
);

/** A pass's gift codes: one month of Plus, single use. */
export const giftCodes = pgTable(
  'gift_codes',
  {
    code: varchar({ length: 16 }).primaryKey(),
    overtureNumber: smallint()
      .notNull()
      .references(() => overturePasses.number, { onDelete: 'cascade' }),
    plan: subscriptionPlan().notNull().default('plus'),
    months: smallint().notNull().default(1),
    redeemedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    redeemedAt: timestamp({ withTimezone: true }),
    /** The gifted plan the redemption created. */
    planGrantId: snowflake().references(() => planGrants.id, { onDelete: 'set null' }),
    /** Voided without being redeemed: when the pass is revoked. */
    voidedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('gift_codes_overture_number_idx').on(table.overtureNumber)],
);

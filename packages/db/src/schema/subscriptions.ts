/**
 * Subscriptions and what's needed to bill them (docs/02 and docs/06).
 *
 * The payment provider (Stripe since 0.0.29; Polar before, kept as read-only history) is the
 * source of truth for billing; this is our copy, the one the limits are decided from. It's
 * only written from the provider's signed webhooks. What the staff gifts goes apart, in
 * `plan_grants`.
 */
import { type Product } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { guilds } from './guilds.js';
import { users } from './users.js';

export const subscriptionPlan = pgEnum('subscription_plan', ['plus', 'pro']);
export const subscriptionStatus = pgEnum('subscription_status', [
  'active',
  'past_due',
  'canceled',
  'expired',
]);
export const recurringInterval = pgEnum('recurring_interval', ['month', 'year']);
/**
 * Who charged it (docs/02, 0.0.29): `polar` for what was bought before Klang switched to Stripe
 * (read-only history), `stripe` for everything since. The default is `polar` because every row
 * from before the column existed was written by Polar; the API always writes it.
 */
export const billingProvider = pgEnum('billing_provider', ['polar', 'stripe']);

/** What both share: billing status, as the provider tells it. */
function billingColumns() {
  return {
    status: subscriptionStatus().notNull(),
    currentPeriodEnd: timestamp({ withTimezone: true }),
    cancelAtPeriodEnd: boolean().notNull().default(false),
    /** Since when it's unpaid: the 3-day grace counts from here. */
    pastDueSince: timestamp({ withTimezone: true }),
    /** A refund revokes forever, even if the provider later says it's still alive. */
    refundedAt: timestamp({ withTimezone: true }),
    /** In the smallest unit of `currency`: cents. */
    amount: integer().notNull().default(0),
    /** The one the provider charged in, lower case (`eur`, `usd`). Always written by the API. */
    currency: text().notNull(),
    recurringInterval: recurringInterval().notNull().default('month'),
    /**
     * A change scheduled for renewal (docs/06, changing plans): Polar's `pending_update`, or
     * the next phase of a Stripe subscription schedule, translated to our catalogue. All three
     * at once or none.
     */
    pendingProduct: text().$type<Product>(),
    pendingInterval: recurringInterval(),
    pendingAppliesAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  };
}

export const subscriptions = pgTable(
  'subscriptions',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: billingProvider().notNull().default('polar'),
    /** The provider's subscription: Stripe's `sub_…` (Polar's id, in the history). */
    providerSubscriptionId: text().notNull().unique(),
    /** The provider's customer: Stripe's `cus_…` (`billing_customers`). */
    providerCustomerId: text().notNull(),
    plan: subscriptionPlan().notNull(),
    /** The server a Pro applies its included Tier 1 to. */
    boostedGuildId: snowflake().references(() => guilds.id, { onDelete: 'set null' }),
    ...billingColumns(),
  },
  (table) => [
    index('subscriptions_user_id_idx').on(table.userId),
    index('subscriptions_boosted_guild_id_idx').on(table.boostedGuildId),
  ],
);

export const guildSubscriptions = pgTable(
  'guild_subscriptions',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    subscriberUserId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: billingProvider().notNull().default('polar'),
    providerSubscriptionId: text().notNull().unique(),
    /** NULL in Polar's rows: Polar found the customer by our user id. */
    providerCustomerId: text(),
    tier: smallint().notNull(),
    ...billingColumns(),
  },
  (table) => [
    index('guild_subscriptions_guild_id_idx').on(table.guildId),
    index('guild_subscriptions_subscriber_idx').on(table.subscriberUserId),
  ],
);

/**
 * The subscription a webhook touches, in Stripe's shape and in Polar's (docs/02, 0.0.29). It's
 * the expression of the history index, and queries have to use this same one to take advantage
 * of it. The first one present wins:
 * - Polar's `order.*`: `data.subscription_id`;
 * - Stripe's `checkout.session.*`: `data.object.subscription`;
 * - Stripe's `invoice.*`: `data.object.parent.subscription_details.subscription`;
 * - Stripe's `customer.subscription.*`: `data.object.id` (in the other Stripe events, the
 *   object's own id, `in_…` or `ch_…`, which matches no subscription);
 * - Polar's `subscription.*`: `data.id`.
 */
export const webhookSubscriptionId = sql`coalesce("payload" #>> '{data,subscription_id}', "payload" #>> '{data,object,subscription}', "payload" #>> '{data,object,parent,subscription_details,subscription}', "payload" #>> '{data,object,id}', "payload" #>> '{data,id}')`;

/** Every provider webhook with a valid signature, raw (docs/06). */
export const processedWebhooks = pgTable(
  'processed_webhooks',
  {
    /** Stripe's `event.id` (Polar's `webhook-id`, in the history). Idempotency is this key. */
    eventId: text().primaryKey(),
    provider: billingProvider().notNull().default('polar'),
    type: text().notNull(),
    payload: jsonb().$type<unknown>().notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp({ withTimezone: true }),
    error: text(),
  },
  (table) => [
    index('processed_webhooks_subscription_idx').on(webhookSubscriptionId, table.receivedAt),
  ],
);

/**
 * The Stripe customer of each person (docs/02, 0.0.29). Stripe doesn't find customers by an id
 * of ours, as Polar did with `external_customer_id`: this is the way from a user to their
 * customer (the portal, the staff's payments) and back (a webhook without metadata). Created the
 * first time the person goes to pay; the row goes away with the account.
 */
export const billingCustomers = pgTable('billing_customers', {
  userId: snowflake()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** `cus_…` */
  stripeCustomerId: text().notNull().unique(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Plans the staff gives without charging (docs/02, plan_grants): Plus or Pro to a person, or
 * a tier to a server. They count as a subscription with benefits while in effect (`ended_at`
 * NULL and `expires_at` NULL or in the future).
 */
export const planGrants = pgTable(
  'plan_grants',
  {
    id: snowflake().primaryKey(),
    userId: snowflake().references(() => users.id, { onDelete: 'cascade' }),
    guildId: snowflake().references(() => guilds.id, { onDelete: 'cascade' }),
    plan: subscriptionPlan(),
    tier: smallint(),
    /** Why. Only the staff sees it. */
    reason: text().notNull(),
    /** NULL = no end. */
    expiresAt: timestamp({ withTimezone: true }),
    /** Which staff member gave it; NULL if it came from a gift code (`gift_codes`). */
    createdBy: snowflake(),
    /** When it stopped being valid: removed, expired (the sweep) or account deleted. */
    endedAt: timestamp({ withTimezone: true }),
    /** Which staff member removed it; NULL if it expired by itself. */
    endedBy: snowflake(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('plan_grants_user_id_idx')
      .on(table.userId)
      .where(sql`${table.userId} is not null`),
    index('plan_grants_guild_id_idx')
      .on(table.guildId)
      .where(sql`${table.guildId} is not null`),
    index('plan_grants_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`${table.endedAt} is null and ${table.expiresAt} is not null`),
    check(
      'plan_grants_target',
      sql`(${table.userId} is not null and ${table.plan} is not null and ${table.guildId} is null and ${table.tier} is null) or (${table.guildId} is not null and ${table.tier} in (1, 2) and ${table.userId} is null and ${table.plan} is null)`,
    ),
  ],
);

/** LiveKit participant seconds per guild and day. No FK: it's accounting. */
export const voiceUsage = pgTable(
  'voice_usage',
  {
    guildId: snowflake().notNull(),
    day: date().notNull(),
    participantSeconds: bigint({ mode: 'number' }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.day] })],
);

-- Klang 0.0.29 (U1): from Polar to Stripe directly (docs/02, "Del proveedor de pago a Stripe
-- (0.0.29)"; docs/06, "Stripe directo"; docs/07, "La Klang 0.0.29"). The only migration of the
-- version. Nothing is lost: what Polar left (production: one canceled subscription and its
-- webhooks) stays as read-only history with `provider = 'polar'`.
-- - The `polar_*` columns get neutral names: `provider_subscription_id` (`subscriptions`,
--   `guild_subscriptions`), `provider_customer_id` (`subscriptions`, `overture_passes`) and
--   `provider_payment_id` (`overture_passes`, the pass's idempotency), with their unique
--   constraints renamed the same way.
-- - A `provider` column (`billing_provider`: `polar`, `stripe`, default `polar`) in those three
--   tables and in `processed_webhooks`.
-- - `guild_subscriptions.provider_customer_id`, nullable: Polar's rows have none.
-- - `currency` loses Polar's `'usd'` default: the API always writes it (EUR or USD now).
-- - `billing_customers`: a person's Stripe customer.
-- - `processed_webhooks_subscription_idx` rebuilt to read Stripe's events too (the expression is
--   `webhookSubscriptionId` in schema/subscriptions.ts; the panel's history query uses it).
--
-- Written by hand: drizzle-kit only renames a column after asking interactively, and it would
-- drop and recreate the unique constraints.
--
-- A 0.0.28 API and gateways keep running next to this one while the deploy switches, and they
-- name the old columns: every READY reads `subscriptions` with all its columns
-- (`mySubscriptionRow`). So each renamed column leaves a **read-only copy with its old name**,
-- a stored generated column (`polar_subscription_id GENERATED ALWAYS AS
-- (provider_subscription_id)`), that 0.0.28's reads find. 0.0.29 never names them (they aren't
-- in the Drizzle schema) and the 0.0.30 migration drops them, as 0067 dropped `serie`. What
-- 0.0.28 can't do in those minutes is write a Polar subscription or pass (an insert into a
-- generated column fails): Polar retries, and in production nothing is left to buy there.
-- 0.0.28 never names `provider` (it gets `polar`, right for what it writes) nor
-- `billing_customers`, and always writes `currency`.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held until
-- the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.28 keeps running; deploying again retries it.
-- - The cold part first: the enum type and the new table (no lock on anything that exists).
-- - Then, with 1 s, the tables, least read first: `processed_webhooks` (only the webhooks and
--   the panel; the index is rebuilt over 182 rows in production), `overture_passes`,
--   `guild_subscriptions` and, last, `subscriptions`, which every READY reads. Renames and
--   catalog changes take milliseconds; the generated columns rewrite their table (ACCESS
--   EXCLUSIVE while it's copied): 1, 0 and 0 rows in production. Measured in
--   apps/api/src/migration-0079.test.ts and docs/02.
-- - The very last, the foreign key from `billing_customers` to `users`: SHARE ROW EXCLUSIVE on
--   `users` (it blocks writes there, never reads) over an empty table.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. The cold part.
CREATE TYPE "public"."billing_provider" AS ENUM('polar', 'stripe');--> statement-breakpoint
CREATE TABLE "billing_customers" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_customers_stripeCustomerId_unique" UNIQUE("stripe_customer_id")
);--> statement-breakpoint

-- 2. The existing tables, waiting 1 s at most each.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "processed_webhooks" ADD COLUMN "provider" "billing_provider" DEFAULT 'polar' NOT NULL;--> statement-breakpoint
DROP INDEX "processed_webhooks_subscription_idx";--> statement-breakpoint
CREATE INDEX "processed_webhooks_subscription_idx" ON "processed_webhooks" USING btree (coalesce("payload" #>> '{data,subscription_id}', "payload" #>> '{data,object,subscription}', "payload" #>> '{data,object,parent,subscription_details,subscription}', "payload" #>> '{data,object,id}', "payload" #>> '{data,id}'),"received_at");--> statement-breakpoint

ALTER TABLE "overture_passes" RENAME COLUMN "polar_order_id" TO "provider_payment_id";--> statement-breakpoint
ALTER TABLE "overture_passes" RENAME COLUMN "polar_customer_id" TO "provider_customer_id";--> statement-breakpoint
ALTER TABLE "overture_passes" RENAME CONSTRAINT "overture_passes_polarOrderId_unique" TO "overture_passes_providerPaymentId_unique";--> statement-breakpoint
ALTER TABLE "overture_passes" ADD COLUMN "provider" "billing_provider" DEFAULT 'polar' NOT NULL, ADD COLUMN "polar_order_id" text GENERATED ALWAYS AS ("provider_payment_id") STORED, ADD COLUMN "polar_customer_id" text GENERATED ALWAYS AS ("provider_customer_id") STORED;--> statement-breakpoint

ALTER TABLE "guild_subscriptions" RENAME COLUMN "polar_subscription_id" TO "provider_subscription_id";--> statement-breakpoint
ALTER TABLE "guild_subscriptions" RENAME CONSTRAINT "guild_subscriptions_polarSubscriptionId_unique" TO "guild_subscriptions_providerSubscriptionId_unique";--> statement-breakpoint
ALTER TABLE "guild_subscriptions" ADD COLUMN "provider" "billing_provider" DEFAULT 'polar' NOT NULL, ADD COLUMN "provider_customer_id" text, ALTER COLUMN "currency" DROP DEFAULT, ADD COLUMN "polar_subscription_id" text GENERATED ALWAYS AS ("provider_subscription_id") STORED;--> statement-breakpoint

-- 3. Last of the tables, `subscriptions`.
ALTER TABLE "subscriptions" RENAME COLUMN "polar_subscription_id" TO "provider_subscription_id";--> statement-breakpoint
ALTER TABLE "subscriptions" RENAME COLUMN "polar_customer_id" TO "provider_customer_id";--> statement-breakpoint
ALTER TABLE "subscriptions" RENAME CONSTRAINT "subscriptions_polarSubscriptionId_unique" TO "subscriptions_providerSubscriptionId_unique";--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "provider" "billing_provider" DEFAULT 'polar' NOT NULL, ALTER COLUMN "currency" DROP DEFAULT, ADD COLUMN "polar_subscription_id" text GENERATED ALWAYS AS ("provider_subscription_id") STORED, ADD COLUMN "polar_customer_id" text GENERATED ALWAYS AS ("provider_customer_id") STORED;--> statement-breakpoint

-- 4. The foreign key to `users`.
ALTER TABLE "billing_customers" ADD CONSTRAINT "billing_customers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

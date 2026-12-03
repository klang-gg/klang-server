-- Klang 0.0.30 (U2): the read-only `polar_*` copies that 0079 left go (docs/02, "Del proveedor de
-- pago a Stripe (0.0.29)"; docs/07, "La Klang 0.0.30", point 2). 0079 renamed the Polar columns
-- to neutral names and left, for the 0.0.28 that kept running while the deploy switched, a stored
-- generated copy of each with its old name. 0.0.29 never names them (they aren't in the Drizzle
-- schema, nor in any raw SQL), so dropping them now breaks nobody, the 0.0.29 API and gateways
-- that run while 0.0.30 deploys included. The five copies:
-- - `overture_passes.polar_order_id` and `overture_passes.polar_customer_id`;
-- - `guild_subscriptions.polar_subscription_id`;
-- - `subscriptions.polar_subscription_id` and `subscriptions.polar_customer_id`.
--
-- Written by hand (`drizzle-kit generate --custom`): the Drizzle snapshot never had the copies,
-- so `db:generate` doesn't propose dropping them. Raw SQL on purpose: it's what a
-- migration is. `IF EXISTS`, as 0067: a database where they're already gone migrates the same.
--
-- Locks. `DROP COLUMN` only touches the catalog (no table rewrite, a generated column included:
-- the space is reclaimed as rows are rewritten), but takes ACCESS EXCLUSIVE on each table until
-- the transaction ends. So, as 0079, 1 s at most of waiting per table (a longer wait fails the
-- migration, the preDeploy stops and 0.0.29 keeps running; deploying again retries it), least
-- read first: `overture_passes`, `guild_subscriptions` and, last, `subscriptions`, which every
-- READY reads. Measured in apps/api/src/migration-0080.test.ts and docs/02.

SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "overture_passes" DROP COLUMN IF EXISTS "polar_order_id", DROP COLUMN IF EXISTS "polar_customer_id";--> statement-breakpoint
ALTER TABLE "guild_subscriptions" DROP COLUMN IF EXISTS "polar_subscription_id";--> statement-breakpoint
ALTER TABLE "subscriptions" DROP COLUMN IF EXISTS "polar_subscription_id", DROP COLUMN IF EXISTS "polar_customer_id";

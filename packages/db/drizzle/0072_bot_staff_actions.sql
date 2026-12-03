-- Klang 0.0.25 (U9): bots in the staff panel (docs/02, "Bots y aplicaciones", and docs/18). The
-- staff log gets its own actions for the closed beta's list and for an application (viewing,
-- suspending and reactivating it), and suspending an application becomes a decision of its own,
-- `application_suspension`, with its notice to the application's owner (DSA, art. 17).
--
-- A 0.0.24 API and gateway keep running next to this one while the deploy switches, so everything
-- is additive: six enum values and nothing else (not used in this migration: Postgres doesn't
-- allow it before the commit). 0.0.24 never writes them. Reading them, a 0.0.24 panel shows an
-- unknown action by its name, and a 0.0.24 API that reads an `application_suspension` row (a
-- bot's or an owner's decisions) passes the type through as it is.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end. `ADD VALUE` locks only the enum type, never a table: `lock_timeout` bounds the
-- wait anyway, so a stuck statement fails the preDeploy and 0.0.24 keeps running.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

ALTER TYPE "public"."sanction_type" ADD VALUE 'application_suspension';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'bot_developer_add';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'bot_developer_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'application_view';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'application_suspend';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'application_unsuspend';

-- Klang 0.0.26 (U11): the signup blocks, reworked for shared IPs (docs/02, `signup_blocks`,
-- `signup_flags` and `signup_attempts`; docs/09, coming back with another account). Behind a mobile
-- carrier's CGNAT hundreds of people share one IPv4, so from 0.0.26 an IP alone no longer refuses
-- a sign-up: the account is created and flagged for the staff (`signup_flags`). The device still
-- refuses, and each refused sign-up is kept 30 days (`signup_attempts`) to answer whoever writes
-- to the contact address. When sanctioning, an IP used by at least 3 other devices in 30 days counts as
-- shared: it's recorded with `shared` and flags nothing (`other_devices` says how many).
--
-- A 0.0.25 API keeps running next to this one while the deploy switches, so everything is additive:
-- two enum values (not used in this migration: Postgres doesn't allow it before the commit; 0.0.25
-- never writes them, and a 0.0.25 panel shows an unknown action by its name), two new tables
-- nobody else reads, and two columns on `signup_blocks` with a constant default (0.0.25 never
-- names them: Drizzle's `select()` names its own columns, and its inserts take the default). A
-- 0.0.25 API still refuses a sign-up by IP during the switch, shared rows included: it's minutes,
-- and it's what it did before.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held until
-- the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.25 keeps running; deploying again retries it.
-- - The cold part first: the enum values (`ADD VALUE` locks the type, never a table), and the two
--   new tables and their indexes (empty: nobody else reads them).
-- - Then, with 1 s, the foreign key into `users` (SHARE ROW EXCLUSIVE: reads go on, its writes
--   wait for the commit; the new table is empty, so it's validated at once).
-- - Last, the ACCESS EXCLUSIVE lock on `signup_blocks` (a small table, read only when creating an
--   account or signing in with a sanction in force). A column with a constant default only touches
--   the catalog (Postgres 11+), it doesn't rewrite a row.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. The enum values (unused in this transaction).
ALTER TYPE "public"."staff_action" ADD VALUE 'signup_flag_clear';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'signup_attempts_search';--> statement-breakpoint

-- 2. The new tables and their indexes.
CREATE TABLE "signup_attempts" (
	"id" bigint PRIMARY KEY NOT NULL,
	"block_id" bigint NOT NULL,
	"kind" "signup_block_kind" NOT NULL,
	"sanction_id" bigint NOT NULL,
	"email" text,
	"ip" text,
	"device_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "signup_flags" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"block_id" bigint NOT NULL,
	"value" text NOT NULL,
	"sanction_id" bigint NOT NULL,
	"sanctioned_user_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	"cleared_by" bigint
);
--> statement-breakpoint
CREATE INDEX "signup_attempts_email_idx" ON "signup_attempts" USING btree ("email","id") WHERE "signup_attempts"."email" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "signup_attempts_ip_idx" ON "signup_attempts" USING btree ("ip","id") WHERE "signup_attempts"."ip" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "signup_attempts_created_at_idx" ON "signup_attempts" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "signup_flags_user_id_key" ON "signup_flags" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "signup_flags_pending_idx" ON "signup_flags" USING btree ("id") WHERE "signup_flags"."cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "signup_flags_cleared_idx" ON "signup_flags" USING btree ("id") WHERE "signup_flags"."cleared_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "signup_flags_created_at_idx" ON "signup_flags" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "signup_flags_cleared_at_idx" ON "signup_flags" USING btree ("cleared_at");--> statement-breakpoint

-- 3. The foreign key into `users`, waiting 1 s at most.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "signup_flags" ADD CONSTRAINT "signup_flags_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- 4. Last, the two columns on `signup_blocks` (catalog only).
ALTER TABLE "signup_blocks" ADD COLUMN "shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "signup_blocks" ADD COLUMN "other_devices" integer;

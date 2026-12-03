-- Klang 0.0.25 (U15): asking to join the bots beta (docs/02, "Pedir entrar en la beta de bots").
-- Someone outside the list asks from `/developers`; an admin approves it (into `bot_developers`)
-- or rejects it from the panel. One pending request per account (a partial unique index), the
-- panel's queue by a partial index, and someone's history by `(user_id, id)`. The staff log gets
-- the two decisions, and the bell a type of its own for telling the person.
--
-- A 0.0.24 API and gateway keep running next to this one while the deploy switches, so everything
-- is additive: a new enum type and a new table nobody else reads, and four enum values (not
-- used in this migration: Postgres doesn't allow it before the commit). 0.0.24 never writes
-- them. Reading them, a 0.0.24 panel shows an unknown staff action by its name, and a 0.0.24
-- API that lists a `bot_beta_request` notification passes it through as it is (the web is
-- already 0.0.25: `MIN_WEB_VERSION`). Nothing dropped, changed or backfilled.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.24 keeps running; deploying again retries it.
-- - The cold part first: the enum type and values (`ADD VALUE` locks the type, never a table),
--   the new table and its indexes (it's empty: nobody else reads it).
-- - Last, with 1 s, the two foreign keys into `users` (SHARE ROW EXCLUSIVE on it: reads go on,
--   its writes wait for the commit, which comes right after).

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. Enum values (unused in this transaction) and the new type.
ALTER TYPE "public"."staff_action" ADD VALUE 'bot_beta_request_approve';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'bot_beta_request_reject';--> statement-breakpoint
ALTER TYPE "public"."notification_type" ADD VALUE 'bot_beta_request';--> statement-breakpoint
CREATE TYPE "public"."bot_beta_request_status" AS ENUM('pending', 'approved', 'rejected');--> statement-breakpoint

-- 2. The new table and its indexes.
CREATE TABLE "bot_beta_requests" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"text" text NOT NULL,
	"link" text,
	"status" "bot_beta_request_status" DEFAULT 'pending' NOT NULL,
	"decided_by" bigint,
	"decided_at" timestamp with time zone,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "bot_beta_requests_pending_idx" ON "bot_beta_requests" USING btree ("id") WHERE "bot_beta_requests"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "bot_beta_requests_open_key" ON "bot_beta_requests" USING btree ("user_id") WHERE "bot_beta_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "bot_beta_requests_user_id_idx" ON "bot_beta_requests" USING btree ("user_id","id");--> statement-breakpoint

-- 3. The foreign keys into `users`, last and with a short wait.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "bot_beta_requests" ADD CONSTRAINT "bot_beta_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_beta_requests" ADD CONSTRAINT "bot_beta_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;

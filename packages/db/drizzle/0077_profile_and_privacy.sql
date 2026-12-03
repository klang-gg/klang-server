-- Klang 0.0.28 (U1): more profile and more privacy, and the bots' verification (docs/02, "Perfil
-- y privacidad (0.0.28)"; docs/07, "La Klang 0.0.28"). Every column the units U2-U9 build on:
-- - `users`: pronouns (P2), the custom status (P1: text, emoji, expiry), the two-colour theme (P4)
--   and the links (P5);
-- - `user_settings`: who can send you friend requests (R1), message requests (R2), who sees your
--   status (R6) and showing the mutuals (R5);
-- - `guild_members`: the per-server banner and bio (P3; the avatar was already there), the
--   per-server DM setting (R3) and since when a DM is in your requests (R2), with a partial index
--   for the Requests tab;
-- - `attachments.description`, the alternative text bots and webhooks send;
-- - `applications`: the verification (D.10) and a partial index for the panel's queue
--   (`verified_at` already existed, from 0071);
-- - `report_target_type` gets `application`, and `staff_action` the two verification decisions.
-- The search index of the v2 messages is 0078, apart (U8), without a transaction.
--
-- A 0.0.27 API and gateways keep running next to this one while the deploy switches, so everything
-- is additive: three new enum types, three enum values (not used in this migration: Postgres
-- doesn't allow it before the commit; 0.0.27 never writes them, and a 0.0.27 panel shows an
-- unknown action by its name), and nullable columns or columns with a constant default that
-- leaves everything as it was (0.0.27 never names them: Drizzle's `select()` names its own
-- columns, and its inserts take the default). The only default that changes behaviour,
-- `message_requests = true` (Q4), does nothing until a 0.0.28 API reads it, and then only for new
-- DMs. Nothing dropped or renamed, no backfill.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held until
-- the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.27 keeps running; deploying again retries it.
-- - The cold part first: the new enum types and values (`ADD VALUE` locks the type, never a table).
-- - Then, with 1 s, the ACCESS EXCLUSIVE locks, one statement per table (each table locked once).
--   A nullable column, or one with a constant default, only touches the catalog (Postgres 11+),
--   it doesn't rewrite a row, so each lock is held for milliseconds; the short wait matters as
--   much: while one waits for a reader, every new reader queues behind it.
-- - `guild_members` goes **first** of those: its partial index has to scan the whole table (all
--   of it NULL, so the index is empty), and doing it first keeps that scan out of the other
--   tables' locks; `guild_members` itself is blocked during it (measured: about 30 ms per
--   million rows with the table in memory, more if it has to be read from disk). The other
--   tables wait only for catalog changes behind it.
-- - Then `applications` (small, its partial index is empty), `attachments`, `user_settings` and,
--   the very last, `users`, which every READY and every message author reads.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. The enum types and values (the values unused in this transaction).
CREATE TYPE "public"."friend_requests_from" AS ENUM('everyone', 'friends_of_friends', 'mutual_servers', 'nobody');--> statement-breakpoint
CREATE TYPE "public"."presence_audience" AS ENUM('everyone', 'friends', 'mutual_servers');--> statement-breakpoint
CREATE TYPE "public"."application_verification" AS ENUM('none', 'pending', 'verified', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."report_target_type" ADD VALUE 'application';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'application_verification_approve';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'application_verification_reject';--> statement-breakpoint

-- 2. The ACCESS EXCLUSIVE locks, waiting 1 s at most each. `guild_members` first, with its index.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "guild_members" ADD COLUMN "banner_url" text, ADD COLUMN "bio" text, ADD COLUMN "allow_dms" boolean DEFAULT true NOT NULL, ADD COLUMN "request_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "guild_members_requests_idx" ON "guild_members" USING btree ("user_id") WHERE "guild_members"."request_since" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "verification_status" "application_verification" DEFAULT 'none' NOT NULL, ADD COLUMN "verification_requested_at" timestamp with time zone, ADD COLUMN "verification_request" jsonb;--> statement-breakpoint
CREATE INDEX "applications_verification_pending_idx" ON "applications" USING btree ("verification_requested_at") WHERE "applications"."verification_status" = 'pending';--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "friend_requests_from" "friend_requests_from" DEFAULT 'everyone' NOT NULL, ADD COLUMN "message_requests" boolean DEFAULT true NOT NULL, ADD COLUMN "presence_audience" "presence_audience" DEFAULT 'everyone' NOT NULL, ADD COLUMN "show_mutuals" boolean DEFAULT true NOT NULL;--> statement-breakpoint

-- 3. Last, `users`.
ALTER TABLE "users" ADD COLUMN "pronouns" text, ADD COLUMN "custom_status_text" text, ADD COLUMN "custom_status_emoji" jsonb, ADD COLUMN "custom_status_expires_at" timestamp with time zone, ADD COLUMN "profile_colors" integer[], ADD COLUMN "profile_links" jsonb;

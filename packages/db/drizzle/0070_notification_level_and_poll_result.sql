-- Klang 0.0.24 (second part): the notification level of each person in each server, and the
-- notice a poll leaves when it ends (docs/02, "Nivel de avisos" and polls).
--
-- A 0.0.23 API keeps running next to this one while the deploy switches, so everything is
-- additive: a new enum, a new enum value (not used in this migration: Postgres doesn't allow it
-- before the commit) and two nullable columns without a default (no table rewrite). 0.0.23
-- never names them.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.23 keeps running; deploying again retries it.
-- - The cold part first: the enum and its value.
-- - Then, with 1 s, the ACCESS EXCLUSIVE locks: `guild_members` (read by every READY) and,
--   last, `messages` and its partitions, the hottest table. Adding a nullable column without a
--   default only touches the catalog, so each lock lasts as long as it takes to get it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

CREATE TYPE "public"."notification_level" AS ENUM('all', 'mentions', 'nothing');--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'poll_result';--> statement-breakpoint

SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "guild_members" ADD COLUMN "notification_level" "notification_level";--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "poll_end" jsonb;

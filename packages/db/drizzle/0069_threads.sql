-- Klang 0.0.24: public threads (docs/02, threads). A thread is a `channels` row with
-- `type = 'thread'` and `parent_id` = its channel; who follows it goes in `thread_members`.
--
-- A 0.0.23 API keeps running next to this one while the deploy switches, so everything is
-- additive: new enum values (not used in this migration: Postgres doesn't allow it before the
-- commit), a new table, two nullable columns and one with a constant default on `channels`
-- (no table rewrite), the message trigger's function replaced in place (0.0.23 never names the
-- new column, and no thread exists until 0.0.24 makes one), and permission bits added to roles.
--
-- **The indexes aren't here.** `channels_guild_id_idx` becomes partial (`WHERE type <>
-- 'thread'`) and `channels_threads_idx` is new (`WHERE type = 'thread'`). Both predicates use
-- `'thread'`, a value this transaction adds, which Postgres refuses to use before the commit;
-- and building them here would also hold a SHARE lock on `channels` (every READY's table) until
-- the end. They're built right after, out of the transaction and with `CREATE INDEX
-- CONCURRENTLY` (reads and writes go on), by `ensureThreadIndexes` (src/thread-indexes.ts),
-- which migrate.ts calls after every migration run: idempotent, the new partial index built
-- before the old full one is dropped, so `channels` is never without one. The snapshot of this
-- migration has them, so `drizzle-kit generate` sees no difference.
--
-- Raw SQL on purpose: the trigger's function, the permission backfill and the
-- lock order.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.23 keeps running; deploying again retries it.
-- - The cold part first: the enum values, the new table (without its foreign keys yet) and
--   the function (`CREATE OR REPLACE FUNCTION` locks no table).
-- - Then, with 1 s, the roles: an UPDATE (ROW EXCLUSIVE: reads go on, only those rows' writes
--   wait). One statement, each row written once; a few thousand rows in production.
-- - Last, with 500 ms, what every READY reads: the foreign keys to `users` and `channels`
--   (SHARE ROW EXCLUSIVE: reads go on) and `channels`' new columns (ACCESS EXCLUSIVE, a
--   catalog change: nullable columns and a constant default don't rewrite a row; the owner's
--   foreign key validates over NULLs only). Taken at the end, it's held for milliseconds; the
--   short wait matters as much: while it waits for a reader, every new reader queues behind it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. Enum values (unused in this transaction).
ALTER TYPE "public"."channel_type" ADD VALUE 'thread';--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'thread_created';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'thread_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'thread_delete';--> statement-breakpoint

-- 2. Who follows each thread.
CREATE TABLE "thread_members" (
	"thread_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "thread_members_thread_id_user_id_pk" PRIMARY KEY("thread_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "thread_members_user_id_idx" ON "thread_members" USING btree ("user_id","thread_id");--> statement-breakpoint

-- 3. A message also counts in its thread (`message_count`), in the message's own INSERT, like
-- `last_message_id` (0003): no round trip of its own on the message's path (docs/01). The
-- column is NULL outside threads, and `NULL + 1` stays NULL, so a channel's row is only
-- written when its `last_message_id` moves, as before. Going down, in the transaction that
-- turns a message into a tombstone (apps/api/src/messages.ts).
CREATE OR REPLACE FUNCTION sync_channel_last_message()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE channels
  SET last_message_id = GREATEST(last_message_id, NEW.id),
      message_count = message_count + 1
  WHERE id = NEW.channel_id
    AND (last_message_id IS NULL OR last_message_id < NEW.id OR message_count IS NOT NULL);

  RETURN NULL;
END;
$$;--> statement-breakpoint

-- 4. The new permissions for the servers that already exist (docs/04): `CREATE_THREADS` (bit
-- 15) and `SEND_MESSAGES_IN_THREADS` (16) to every `@everyone` that can write
-- (`SEND_MESSAGES`, bit 1), and `MANAGE_THREADS` (32) to every role that manages messages
-- (`MANAGE_MESSAGES`, bit 2). The overwrites aren't touched, as in Discord.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions"
    | (CASE WHEN "is_everyone" AND ("permissions" & 2) <> 0 THEN 98304 ELSE 0 END)
    | (CASE WHEN ("permissions" & 4) <> 0 THEN 4294967296 ELSE 0 END)
  WHERE ("is_everyone" AND ("permissions" & 2) <> 0 AND ("permissions" & 98304) <> 98304)
    OR (("permissions" & 4) <> 0 AND ("permissions" & 4294967296) = 0);--> statement-breakpoint

-- 5. Last, what every READY reads, with the shortest wait (above).
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
ALTER TABLE "thread_members" ADD CONSTRAINT "thread_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "owner_id" bigint, ADD COLUMN "locked" boolean DEFAULT false NOT NULL, ADD COLUMN "message_count" integer;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_members" ADD CONSTRAINT "thread_members_thread_id_channels_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;

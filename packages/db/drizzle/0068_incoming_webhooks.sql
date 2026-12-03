-- Klang 0.0.23: incoming webhooks, compatible with Discord (docs/02, incoming webhooks).
-- Numbered 0068: 0067 is the cleanup's (dropping `stats_*.serie`), which goes first.
--
-- A 0.0.22 API keeps running next to this one while the deploy switches, so everything is
-- additive: new enum values (not used in this migration: Postgres doesn't allow it before the
-- commit), a new table and three nullable columns without a default on `messages`, which
-- 0.0.22 never names (it selects them, but `select *` through Drizzle names its own columns).
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.22 keeps running; deploying again retries it.
-- - The cold part first: the enum values and the new table. Its foreign keys take a SHARE ROW
--   EXCLUSIVE lock on `guilds`, `channels` and `users` (reads go on, writes wait for the
--   commit); the table is empty, so there's nothing to validate.
-- - Last, with 1 s, the ACCESS EXCLUSIVE lock on `messages` (and its partitions), the hottest
--   table: adding nullable columns without a default only touches the catalog, it doesn't
--   rewrite a row (like `automod` or `sticker_id`), so the lock is held for milliseconds. Taken
--   at the end, nothing else runs while it's held; the short wait matters as much: while this
--   waits for a reader, every new reader queues behind it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

ALTER TYPE "public"."audit_action" ADD VALUE 'webhook_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'webhook_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'webhook_delete';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'webhook_remove';--> statement-breakpoint

CREATE TABLE "webhooks" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"creator_id" bigint,
	"name" text NOT NULL,
	"avatar_key" text,
	"token_encrypted" "bytea" NOT NULL,
	"can_mention_everyone" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "webhooks_channel_id_idx" ON "webhooks" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "webhooks_guild_id_idx" ON "webhooks" USING btree ("guild_id");--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint

SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "webhook_id" bigint, ADD COLUMN "webhook_author" jsonb, ADD COLUMN "rich_embeds" jsonb;

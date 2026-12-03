-- Klang 0.0.26 (U1): bot commands and interactions, the base (docs/02, `application_commands`;
-- docs/12, section 13, "En la 0.0.26"; docs/04, "Comandos de apps"). The commands an application
-- registers (`application_commands`) and who can use them per role and channel
-- (`application_command_permissions`); an application's Ed25519 key pair and interactions URL; a
-- bot's answers in `messages` (`application_id`, `interaction_metadata` and two message types);
-- and the new permission `USE_APPLICATION_COMMANDS` (bit 17) for the servers that already exist.
--
-- A 0.0.25 API and gateways keep running next to this one while the deploy switches, so everything
-- is additive: a new enum type, two new tables nobody else reads, two message type values (not
-- used in this migration: Postgres doesn't allow it before the commit; 0.0.25 never writes them),
-- nullable columns without a default on `applications` and `messages` (0.0.25 never names them:
-- Drizzle's `select()` names its own columns), and bit 17 added to roles and overwrites. 0.0.25
-- doesn't know bit 17: it ignores it when computing and translating (its bot layer still
-- synthesizes Discord's 31 from `SEND_MESSAGES`, which this backfill copies), and a role saved
-- from a 0.0.25 web keeps it (unknown bits aren't dropped). Nothing dropped or renamed.
--
-- The backfill (docs/04, "Comandos de apps", decision P2), so nothing changes for anybody:
-- - every `@everyone` gets bit 17 (131072);
-- - every other role that can write (`SEND_MESSAGES`, bit 1) gets it too;
-- - in channel overwrites it follows `SEND_MESSAGES` on each side: an allow of bit 1 gets an allow
--   of bit 17, a deny of bit 1 a deny of bit 17 (a read-only channel stays without commands);
-- - a row a bot wrote (`compat_*` not NULL: the managed roles of 0.0.25) takes bit 17 from the
--   Discord bit 31 (2147483648) it stored there, not from `SEND_MESSAGES`.
-- It's what bots read until now as bit 31 (synthesized from `SEND_MESSAGES`, or `compat`), except
-- that an `@everyone` that can't write gets it anyway (P2). The `compat_*` columns aren't touched:
-- from 0.0.26 bit 31 is translated, and a 31 left in them is ignored.
--
-- No index on `(application_id, guild_id)` apart: the unique constraint starts with those two
-- columns (NULLS NOT DISTINCT, so the globals are one more scope) and serves every list.
--
-- Raw SQL on purpose: the permission backfill and the lock order.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held until
-- the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.25 keeps running; deploying again retries it.
-- - The cold part first: the enum type and values (`ADD VALUE` locks the type, never a table),
--   the two new tables and their indexes (empty: nobody else reads them).
-- - Then, with 1 s, the foreign keys into `applications` and `guilds` (SHARE ROW EXCLUSIVE: reads
--   go on, their writes wait for the commit) and the two UPDATEs (ROW EXCLUSIVE on `roles` and
--   `channel_overwrites`: reads go on, only those rows' writes wait). One statement each, each row
--   written once; a few thousand rows in production.
-- - Last, the ACCESS EXCLUSIVE locks, one statement per table: `applications` (small) and, the
--   very last, `messages` and its partitions, the hottest table. Adding nullable columns without
--   a default only touches the catalog, it doesn't rewrite a row (like `webhook_id` in 0068), so
--   each lock is held for milliseconds; the short wait matters as much: while one waits for a
--   reader, every new reader queues behind it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. The enum type and values (the values unused in this transaction).
CREATE TYPE "public"."application_command_permission_type" AS ENUM('role', 'user', 'channel');--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'chat_input_command';--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'context_menu_command';--> statement-breakpoint

-- 2. The new tables and their indexes.
CREATE TABLE "application_commands" (
	"id" bigint PRIMARY KEY NOT NULL,
	"application_id" bigint NOT NULL,
	"guild_id" bigint,
	"type" smallint NOT NULL,
	"name" text NOT NULL,
	"name_localizations" jsonb,
	"description" text DEFAULT '' NOT NULL,
	"description_localizations" jsonb,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_member_permissions" bigint,
	"contexts" smallint[],
	"nsfw" boolean DEFAULT false NOT NULL,
	"version" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_commands_name_key" UNIQUE NULLS NOT DISTINCT("application_id","guild_id","type","name")
);
--> statement-breakpoint
CREATE TABLE "application_command_permissions" (
	"guild_id" bigint NOT NULL,
	"command_id" bigint NOT NULL,
	"application_id" bigint NOT NULL,
	"target_id" bigint NOT NULL,
	"target_type" "application_command_permission_type" NOT NULL,
	"allowed" boolean NOT NULL,
	CONSTRAINT "application_command_permissions_pk" PRIMARY KEY("guild_id","command_id","target_id")
);
--> statement-breakpoint
CREATE INDEX "application_commands_guild_id_idx" ON "application_commands" USING btree ("guild_id") WHERE "application_commands"."guild_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "application_command_permissions_application_idx" ON "application_command_permissions" USING btree ("application_id","guild_id");--> statement-breakpoint

-- 3. The foreign keys into `applications` and `guilds` (SHARE ROW EXCLUSIVE: reads go on).
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_commands" ADD CONSTRAINT "application_commands_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_command_permissions" ADD CONSTRAINT "application_command_permissions_application_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_command_permissions" ADD CONSTRAINT "application_command_permissions_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- 4. `USE_APPLICATION_COMMANDS` (bit 17, 131072) for the servers that already exist (above).
UPDATE "roles" SET "permissions" = "permissions" | 131072
  WHERE ("permissions" & 131072) = 0
    AND ("is_everyone" OR CASE
      WHEN "compat_permissions" IS NULL THEN ("permissions" & 2) <> 0
      ELSE ("compat_permissions" & 2147483648) <> 0
    END);--> statement-breakpoint
UPDATE "channel_overwrites" SET
    "allow" = "allow" | (CASE
      WHEN (CASE WHEN "compat_allow" IS NULL THEN ("allow" & 2) <> 0 ELSE ("compat_allow" & 2147483648) <> 0 END)
      THEN 131072 ELSE 0 END),
    "deny" = "deny" | (CASE
      WHEN (CASE WHEN "compat_deny" IS NULL THEN ("deny" & 2) <> 0 ELSE ("compat_deny" & 2147483648) <> 0 END)
      THEN 131072 ELSE 0 END)
  WHERE (("allow" & 131072) = 0
      AND (CASE WHEN "compat_allow" IS NULL THEN ("allow" & 2) <> 0 ELSE ("compat_allow" & 2147483648) <> 0 END))
    OR (("deny" & 131072) = 0
      AND (CASE WHEN "compat_deny" IS NULL THEN ("deny" & 2) <> 0 ELSE ("compat_deny" & 2147483648) <> 0 END));--> statement-breakpoint

-- 5. Last, the ACCESS EXCLUSIVE locks (catalog-only changes), one statement per table, `messages`
-- the very last.
ALTER TABLE "applications" ADD COLUMN "verify_key" text, ADD COLUMN "signing_key_encrypted" "bytea", ADD COLUMN "interactions_endpoint_url" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "application_id" bigint, ADD COLUMN "interaction_metadata" jsonb;

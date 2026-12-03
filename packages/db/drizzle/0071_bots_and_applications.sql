-- Klang 0.0.25: bots and the public API, the common base (docs/02, "Bots y aplicaciones";
-- docs/12, section 13). An application has one bot, a `users` row with `bot = true` and the
-- application's id; `application_tokens` keeps its token's hash, `application_installations`
-- where it is, `bot_developers` the closed beta's list (with the developer terms each person
-- accepted). Roles gain the bot's managed role and, with channel overwrites, the Discord bits
-- that Klang doesn't have (`compat_*`, which never grant anything).
--
-- A 0.0.24 API and gateway keep running next to this one while the deploy switches, so
-- everything is additive: two enum values (not used in this migration: Postgres doesn't allow
-- it before the commit, and 0.0.24 never writes them), four new tables, nullable columns
-- without a default on `roles` and `channel_overwrites`, and one with a constant default on
-- `users` (no table rewrite). 0.0.24 never names any of them: Drizzle's `select()` names its own
-- columns, and none of its INSERTs needs them. No backfill, nothing dropped or changed.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.24 keeps running; deploying again retries it.
-- - The cold part first: the enum values, the new tables, their indexes and the foreign keys
--   between them (they're empty: nothing to validate, nobody else reads them).
-- - Then, with 1 s, the foreign keys that point at `guilds`, `users` and `roles` (SHARE ROW
--   EXCLUSIVE on those: reads go on, their writes wait for the commit).
-- - Last, the ACCESS EXCLUSIVE locks, one statement per table: `channel_overwrites`, `roles` (its
--   two columns and the managed role's foreign key, which validates over NULLs only) and,
--   last of all, `users`, which every request reads. Adding a nullable column, or one with a
--   constant default, only touches the catalog, so each lock lasts as long as it takes to get
--   it; taken at the end, it's held for milliseconds. The short wait matters as much: while
--   one waits for a reader, every new reader queues behind it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. Enum values (unused in this transaction).
ALTER TYPE "public"."audit_action" ADD VALUE 'bot_add';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'bot_remove';--> statement-breakpoint

-- 2. The new tables, their indexes and the foreign keys among them.
CREATE TABLE "applications" (
	"id" bigint PRIMARY KEY NOT NULL,
	"owner_id" bigint NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon_key" text,
	"flags" integer DEFAULT 0 NOT NULL,
	"guild_limit" integer DEFAULT 100 NOT NULL,
	"verified_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	"suspension_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "application_tokens" (
	"application_id" bigint PRIMARY KEY NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "application_installations" (
	"application_id" bigint NOT NULL,
	"guild_id" bigint NOT NULL,
	"installer_id" bigint,
	"managed_role_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_installations_application_id_guild_id_pk" PRIMARY KEY("application_id","guild_id")
);
--> statement-breakpoint
CREATE TABLE "bot_developers" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"granted_by" bigint,
	"note" text DEFAULT '' NOT NULL,
	"terms_version" text,
	"terms_accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "applications_owner_id_idx" ON "applications" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "application_tokens_token_hash_key" ON "application_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "application_installations_guild_id_idx" ON "application_installations" USING btree ("guild_id");--> statement-breakpoint
CREATE INDEX "application_installations_managed_role_id_idx" ON "application_installations" USING btree ("managed_role_id") WHERE "application_installations"."managed_role_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "application_tokens" ADD CONSTRAINT "application_tokens_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_installations" ADD CONSTRAINT "application_installations_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- 3. The foreign keys to the tables everyone uses (SHARE ROW EXCLUSIVE: reads go on).
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "application_installations" ADD CONSTRAINT "application_installations_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_installations" ADD CONSTRAINT "application_installations_managed_role_id_roles_id_fk" FOREIGN KEY ("managed_role_id") REFERENCES "public"."roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_installations" ADD CONSTRAINT "application_installations_installer_id_users_id_fk" FOREIGN KEY ("installer_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_id_users_id_fk" FOREIGN KEY ("id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_developers" ADD CONSTRAINT "bot_developers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bot_developers" ADD CONSTRAINT "bot_developers_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint

-- 4. Last, the ACCESS EXCLUSIVE locks (catalog-only changes), one statement per table, `users` last.
ALTER TABLE "channel_overwrites" ADD COLUMN "compat_allow" bigint, ADD COLUMN "compat_deny" bigint;--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "application_id" bigint, ADD COLUMN "compat_permissions" bigint, ADD CONSTRAINT "roles_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "bot" boolean DEFAULT false NOT NULL;

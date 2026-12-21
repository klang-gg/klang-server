-- Klang 0.0.32 (docs/19, M2): the phone's notifications (docs/02, "Los avisos del móvil").
-- - `push_devices`, a session's phone: where its notifications go. It goes with its session and
--   its user (`ON DELETE CASCADE`).
-- - `guild_members_notify_all_idx`: whoever has "All messages" in a server, so the push consumer
--   doesn't walk every member for each message.
--
-- Additive: a 0.0.31 API and gateways keep running next to this one while the deploy switches, and
-- never name the new table nor use the index.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held until
-- the end. `CREATE TABLE` and its foreign keys take SHARE ROW EXCLUSIVE on `users` and `sessions`
-- (they block writes there, not reads) only for a catalog change; the partial index takes SHARE
-- on `guild_members` (writes wait, reads don't) while it scans the table once (about 30 ms per
-- million rows in memory, measured with 0077's) and stays almost empty. 1 s of waiting for each
-- lock at most: a longer wait fails the migration, the preDeploy stops and 0.0.31 keeps running;
-- deploying again retries it. The index goes first so its scan isn't inside the other locks.

SET LOCAL lock_timeout = '1s';--> statement-breakpoint
CREATE INDEX "guild_members_notify_all_idx" ON "guild_members" USING btree ("guild_id") WHERE "guild_members"."notification_level" = 'all';--> statement-breakpoint
CREATE TYPE "public"."push_platform" AS ENUM('ios', 'android');--> statement-breakpoint
CREATE TABLE "push_devices" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"session_id" bigint NOT NULL,
	"platform" "push_platform" NOT NULL,
	"token" text NOT NULL,
	"locale" text NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_session_id_key" ON "push_devices" USING btree ("session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_platform_token_key" ON "push_devices" USING btree ("platform","token");--> statement-breakpoint
CREATE INDEX "push_devices_user_id_idx" ON "push_devices" USING btree ("user_id");

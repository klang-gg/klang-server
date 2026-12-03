-- Notificaciones y avisos que se confirman (docs/02, octubre de 2026).
CREATE TYPE "public"."notification_type" AS ENUM('mention', 'reply', 'friend_request', 'friend_accept', 'warning', 'report_update');--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"type" "notification_type" NOT NULL,
	"actor_id" bigint,
	"guild_id" bigint,
	"channel_id" bigint,
	"message_id" bigint,
	"sanction_id" bigint,
	"report_id" bigint,
	"data" jsonb,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "acknowledged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_user_id_idx" ON "notifications" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "notifications_sin_leer_idx" ON "notifications" USING btree ("user_id") WHERE "notifications"."read_at" IS NULL;
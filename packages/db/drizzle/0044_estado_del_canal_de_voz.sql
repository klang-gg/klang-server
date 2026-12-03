ALTER TYPE "public"."audit_action" ADD VALUE 'voice_channel_status_update';--> statement-breakpoint
ALTER TABLE "channels" ADD COLUMN "voice_status" text;--> statement-breakpoint
CREATE INDEX "channels_voice_status_idx" ON "channels" USING btree ("id") WHERE "channels"."voice_status" IS NOT NULL;
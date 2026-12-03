ALTER TABLE "guilds" ADD COLUMN "custom_invite_code" "citext";--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "custom_invite_uses" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "guilds_custom_invite_code_key" ON "guilds" USING btree ("custom_invite_code") WHERE "guilds"."custom_invite_code" IS NOT NULL;
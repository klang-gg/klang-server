ALTER TABLE "guilds" ADD COLUMN "welcome_messages" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "welcome_variant" smallint;
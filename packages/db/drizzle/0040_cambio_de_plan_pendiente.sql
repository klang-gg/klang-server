ALTER TABLE "guild_subscriptions" ADD COLUMN "pending_product" text;--> statement-breakpoint
ALTER TABLE "guild_subscriptions" ADD COLUMN "pending_interval" "recurring_interval";--> statement-breakpoint
ALTER TABLE "guild_subscriptions" ADD COLUMN "pending_applies_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_product" text;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_interval" "recurring_interval";--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_applies_at" timestamp with time zone;
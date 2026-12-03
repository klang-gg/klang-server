ALTER TABLE "guilds" ADD COLUMN "overture_booster_id" bigint;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "overture_booster_number" smallint;--> statement-breakpoint
ALTER TABLE "guilds" ADD CONSTRAINT "guilds_overture_booster_id_users_id_fk" FOREIGN KEY ("overture_booster_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
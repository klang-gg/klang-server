-- Portadas de los juegos con IGDB (docs/02, «Portadas de los juegos»). Todo NULL al
-- empezar: el barrido semanal (o `pnpm --filter @klang/api juegos -- --portadas`) las
-- rellena, y `steam_app_id` llega con la siguiente importación de la lista de Discord.
ALTER TABLE "games" ADD COLUMN "steam_app_id" integer;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "igdb_id" integer;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "igdb_cover" text;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "igdb_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_games" ADD COLUMN "igdb_id" integer;--> statement-breakpoint
ALTER TABLE "user_games" ADD COLUMN "igdb_cover" text;--> statement-breakpoint
ALTER TABLE "user_games" ADD COLUMN "igdb_checked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "user_games_igdb_pendientes_idx" ON "user_games" USING btree ("igdb_checked_at") WHERE "user_games"."game_id" IS NULL;
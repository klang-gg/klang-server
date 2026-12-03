-- A qué ha jugado cada uno (docs/02, «user_recent_games»; octubre de 2026).
--
-- 1. La tabla user_recent_games: una fila por persona y juego, con cuándo acabó la
--    última partida que contó (nunca cuánto duró). El juego, por game_id si es del
--    catálogo y por su nombre si es propio: dos índices únicos parciales.
-- 2. user_settings.show_recent_games, «Mostrar a qué has jugado», encendido por defecto.
CREATE TABLE "user_recent_games" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"game_id" bigint,
	"name" text NOT NULL,
	"cover" text,
	"last_played_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "show_recent_games" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "user_recent_games" ADD CONSTRAINT "user_recent_games_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_recent_games" ADD CONSTRAINT "user_recent_games_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_recent_games_user_game_key" ON "user_recent_games" USING btree ("user_id","game_id") WHERE "user_recent_games"."game_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "user_recent_games_user_name_key" ON "user_recent_games" USING btree ("user_id","name") WHERE "user_recent_games"."game_id" IS NULL;--> statement-breakpoint
CREATE INDEX "user_recent_games_user_played_idx" ON "user_recent_games" USING btree ("user_id","last_played_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "user_recent_games_played_idx" ON "user_recent_games" USING btree ("last_played_at");
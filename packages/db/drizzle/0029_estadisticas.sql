-- Estadísticas del servidor (docs/02, «Estadísticas»; octubre de 2026).
--
-- 1. stats_daily y stats_hourly: agregados por día (con canal y persona) y por hora (con
--    canal), que escribe en lote el volcado de la API. Las claves primarias son también
--    el índice de las consultas; un BRIN por fecha para el barrido de lo caducado (90 días
--    las horas, 760 los días) y uno parcial por persona para exportar y desligar (RGPD).
-- 2. stats_dashboards: los paneles, compartidos (owner_id nulo) o de una persona.
-- 3. stats_guilds: si el servidor ya tiene su panel «Resumen» y cuándo se miraron sus
--    estadísticas (decide si se mide lo en línea y los juegos).
-- 4. user_settings.show_in_server_stats, «Aparecer en las estadísticas de los servidores»,
--    encendido por defecto.
-- 5. VIEW_GUILD_INSIGHTS (bit 19, 524288) a los roles que ya tenían MANAGE_GUILD (bit 25,
--    33554432): quien configuraba el servidor ve sus estadísticas desde el primer día. Es
--    un permiso de servidor, no de canal: los overwrites no se tocan.
CREATE TABLE "stats_daily" (
	"guild_id" bigint NOT NULL,
	"day" date NOT NULL,
	"serie" smallint NOT NULL,
	"target_id" bigint DEFAULT 0 NOT NULL,
	"user_id" bigint DEFAULT 0 NOT NULL,
	"value" bigint NOT NULL,
	CONSTRAINT "stats_daily_guild_id_serie_day_target_id_user_id_pk" PRIMARY KEY("guild_id","serie","day","target_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "stats_dashboards" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"owner_id" bigint,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"widgets" jsonb NOT NULL,
	"range" jsonb NOT NULL,
	"compare" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stats_guilds" (
	"guild_id" bigint PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_viewed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stats_hourly" (
	"guild_id" bigint NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"serie" smallint NOT NULL,
	"target_id" bigint DEFAULT 0 NOT NULL,
	"value" bigint NOT NULL,
	CONSTRAINT "stats_hourly_guild_id_serie_hour_target_id_pk" PRIMARY KEY("guild_id","serie","hour","target_id")
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "show_in_server_stats" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "stats_dashboards" ADD CONSTRAINT "stats_dashboards_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stats_dashboards" ADD CONSTRAINT "stats_dashboards_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stats_guilds" ADD CONSTRAINT "stats_guilds_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stats_daily_user_idx" ON "stats_daily" USING btree ("user_id","guild_id") WHERE "stats_daily"."user_id" <> 0;--> statement-breakpoint
CREATE INDEX "stats_daily_day_brin" ON "stats_daily" USING brin ("day");--> statement-breakpoint
CREATE INDEX "stats_dashboards_guild_owner_idx" ON "stats_dashboards" USING btree ("guild_id","owner_id","position");--> statement-breakpoint
CREATE INDEX "stats_dashboards_owner_idx" ON "stats_dashboards" USING btree ("owner_id") WHERE "stats_dashboards"."owner_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "stats_guilds_viewed_idx" ON "stats_guilds" USING btree ("last_viewed_at");--> statement-breakpoint
CREATE INDEX "stats_hourly_hour_brin" ON "stats_hourly" USING brin ("hour");--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" | 524288 WHERE "permissions" & 33554432 <> 0;

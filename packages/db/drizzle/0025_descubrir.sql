-- Descubrir (docs/02, «Descubrir»; docs/00): lo que quien gestiona un servidor pone para que
-- se vea sin estar dentro (encendido, descripción, categoría y etiquetas), y lo que hace el
-- equipo (ocultarlo y destacarlo), con sus acciones en el registro del equipo. Los tres
-- índices son parciales: casi ningún servidor se apunta.
CREATE TYPE "public"."discovery_category" AS ENUM('gaming', 'music', 'entertainment', 'tech', 'study', 'anime', 'art', 'community');--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'discovery_hide';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'discovery_unhide';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'discovery_feature';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'discovery_unfeature';--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discoverable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discovery_description" text;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discovery_category" "discovery_category";--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discovery_tags" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discovery_hidden_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "discovery_featured_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "guilds_discovery_idx" ON "guilds" USING btree ("member_count" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "guilds"."discoverable" AND "guilds"."discovery_hidden_at" IS NULL;--> statement-breakpoint
CREATE INDEX "guilds_discovery_featured_idx" ON "guilds" USING btree ("discovery_featured_at") WHERE "guilds"."discovery_featured_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "guilds_discovery_hidden_idx" ON "guilds" USING btree ("discovery_hidden_at") WHERE "guilds"."discovery_hidden_at" IS NOT NULL;
-- Paneles de roles (docs/02, «Paneles de roles»; octubre de 2026). Junta lo que en su rama eran la 0044 y la 0045 (el índice por responsable, para la exportación).
--
-- 1. role_panels: un panel por mensaje (message_id, sin FK a la particionada, como polls),
--    con su título, descripción, modo y botones (options, jsonb validado con Zod al guardar
--    y al leer). managed_by es quien responde del panel (quien lo publicó o lo editó por
--    última vez): en cada pulsación se mira que siga pudiendo dar cada rol (docs/04).
--    El índice (guild_id, message_id) es la lista de Ajustes y el recuento del tope de 25.
-- 2. messages.type gana role_panel, el mensaje del panel en su canal.
-- 3. Las acciones del registro de auditoría: publicar, editar y borrar un panel. Lo que da
--    o quita un panel va como member_role_update con changes.panel.
--> statement-breakpoint
CREATE TYPE "public"."role_panel_mode" AS ENUM('multiple', 'single');--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'role_panel';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'role_panel_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'role_panel_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'role_panel_delete';--> statement-breakpoint
CREATE TABLE "role_panels" (
	"message_id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"managed_by" bigint,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"mode" "role_panel_mode" DEFAULT 'multiple' NOT NULL,
	"options" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "role_panels" ADD CONSTRAINT "role_panels_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_panels" ADD CONSTRAINT "role_panels_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_panels" ADD CONSTRAINT "role_panels_managed_by_users_id_fk" FOREIGN KEY ("managed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "role_panels_guild_id_idx" ON "role_panels" USING btree ("guild_id","message_id");--> statement-breakpoint
CREATE INDEX "role_panels_managed_by_idx" ON "role_panels" USING btree ("managed_by","message_id") WHERE "role_panels"."managed_by" IS NOT NULL;
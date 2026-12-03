-- Tickets (docs/02, «Tickets»; octubre de 2026).
--
-- 1. ticket_panels: un panel por mensaje (message_id, sin FK a la particionada, como
--    role_panels), con su título, descripción y de 1 a 5 tipos de ticket (options, jsonb
--    validado con Zod al guardar y al leer). managed_by es quien responde del panel.
-- 2. tickets: lo que hace ticket a un canal de texto normal (channel_id único, en cascada):
--    número, tipo, quién lo abrió, quién lo atiende, estado y respuestas. Sus índices son
--    los topes (abiertos por servidor y por persona y tipo) y la exportación.
-- 3. guilds.ticket_counter: el último número dado, subido con la fila del servidor bloqueada.
-- 4. messages.ticket_event (nula salvo en los ticket_event: no reescribe la particionada) y
--    los tipos de mensaje ticket_panel y ticket_event.
-- 5. Las acciones del registro de auditoría de paneles y tickets.
--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('open', 'closed');--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'ticket_panel';--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'ticket_event';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_panel_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_panel_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_panel_delete';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_open';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_claim';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_close';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_reopen';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_delete';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_member_add';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_member_remove';--> statement-breakpoint
CREATE TABLE "ticket_panels" (
	"message_id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"managed_by" bigint,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"options" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"panel_message_id" bigint,
	"option_id" text NOT NULL,
	"label" text NOT NULL,
	"number" integer NOT NULL,
	"opened_by" bigint,
	"claimed_by" bigint,
	"status" "ticket_status" DEFAULT 'open' NOT NULL,
	"answers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"closed_by" bigint,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "ticket_counter" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "ticket_event" jsonb;--> statement-breakpoint
ALTER TABLE "ticket_panels" ADD CONSTRAINT "ticket_panels_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_panels" ADD CONSTRAINT "ticket_panels_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ticket_panels" ADD CONSTRAINT "ticket_panels_managed_by_users_id_fk" FOREIGN KEY ("managed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_opened_by_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_claimed_by_users_id_fk" FOREIGN KEY ("claimed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ticket_panels_guild_id_idx" ON "ticket_panels" USING btree ("guild_id","message_id");--> statement-breakpoint
CREATE INDEX "ticket_panels_managed_by_idx" ON "ticket_panels" USING btree ("managed_by","message_id") WHERE "ticket_panels"."managed_by" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_channel_id_key" ON "tickets" USING btree ("channel_id");--> statement-breakpoint
CREATE INDEX "tickets_abiertos_por_persona_idx" ON "tickets" USING btree ("guild_id","opened_by","option_id") WHERE "tickets"."status" = 'open';--> statement-breakpoint
CREATE INDEX "tickets_abiertos_idx" ON "tickets" USING btree ("guild_id") WHERE "tickets"."status" = 'open';--> statement-breakpoint
CREATE INDEX "tickets_opened_by_idx" ON "tickets" USING btree ("opened_by","id") WHERE "tickets"."opened_by" IS NOT NULL;
-- El AutoMod básico de los servidores (docs/02, «AutoMod»; octubre de 2026).
--
-- 1. automod_rules: las reglas de cada servidor (10 como mucho). config y actions son
--    jsonb validado con Zod (@klang/shared, automod.ts) al guardar y al leer. El índice
--    (guild_id, id) es la única forma de leerlas: las de un servidor, para la caché.
-- 2. messages.type gana automod_alert (el aviso en el canal de alertas) y messages gana
--    la columna automod (jsonb, nula salvo en esos avisos). Una columna nula sin valor por
--    defecto no reescribe la tabla particionada.
-- 3. Las acciones del registro de auditoría: crear, editar y borrar una regla, y cada
--    mensaje que el AutoMod bloquea.
--
-- Era la 0031 en su rama; al juntarla con las encuestas (0031) y aislar (0032) pasó a la 0033.
CREATE TYPE "public"."automod_rule_type" AS ENUM('keyword', 'links', 'invites', 'mention_spam');--> statement-breakpoint
ALTER TYPE "public"."message_type" ADD VALUE 'automod_alert';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'automod_rule_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'automod_rule_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'automod_rule_delete';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'automod_block';--> statement-breakpoint
CREATE TABLE "automod_rules" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"name" text NOT NULL,
	"type" "automod_rule_type" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb NOT NULL,
	"actions" jsonb NOT NULL,
	"exempt_role_ids" bigint[] DEFAULT '{}' NOT NULL,
	"exempt_channel_ids" bigint[] DEFAULT '{}' NOT NULL,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "automod" jsonb;--> statement-breakpoint
ALTER TABLE "automod_rules" ADD CONSTRAINT "automod_rules_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automod_rules" ADD CONSTRAINT "automod_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automod_rules_guild_id_idx" ON "automod_rules" USING btree ("guild_id","id");
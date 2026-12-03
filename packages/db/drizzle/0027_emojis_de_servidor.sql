-- Emojis propios de los servidores (docs/02, «Emojis de servidor»; octubre de 2026).
--
-- 1. Las acciones del registro de auditoría: subir, renombrar y borrar un emoji.
-- 2. La tabla guild_emojis. El nombre es citext: único en su servidor sin mirar
--    mayúsculas (`Gato` y `gato` serían el mismo al escribirlo). El índice único
--    (guild_id, name) es también el de «los emojis de este servidor».
-- 3. MANAGE_GUILD_EXPRESSIONS (bit 29, 536870912) a los roles que ya tenían MANAGE_GUILD
--    (bit 25, 33554432): quien configuraba el servidor sigue pudiendo con sus emojis. Es
--    un permiso de servidor, no de canal: los overwrites no se tocan.
ALTER TYPE "public"."audit_action" ADD VALUE 'emoji_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'emoji_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'emoji_delete';--> statement-breakpoint
CREATE TABLE "guild_emojis" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"name" "citext" NOT NULL,
	"animated" boolean DEFAULT false NOT NULL,
	"user_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "guild_emojis" ADD CONSTRAINT "guild_emojis_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_emojis" ADD CONSTRAINT "guild_emojis_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guild_emojis_guild_id_name_idx" ON "guild_emojis" USING btree ("guild_id","name");--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" | 536870912 WHERE "permissions" & 33554432 <> 0;

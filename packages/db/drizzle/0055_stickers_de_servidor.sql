-- Stickers propios de los servidores (docs/02, «Stickers de servidor»; 24 de octubre de 2026).
--
-- 1. Las acciones del registro de auditoría: subir, editar y borrar un sticker.
-- 2. La tabla guild_stickers, calcada de guild_emojis. El nombre es citext: único en su
--    servidor sin mirar mayúsculas. El índice único (guild_id, name) es también el de «los
--    stickers de este servidor» (el READY, la lista de Ajustes, el recuento del tope).
-- 3. messages.sticker_id: el sticker que lleva un mensaje. Sin clave ajena (la tabla está
--    particionada) y nula sin valor por defecto: añadirla no reescribe ninguna partición.
--    El permiso es el de los emojis, MANAGE_GUILD_EXPRESSIONS (migración 0027): no se toca.
ALTER TYPE "public"."audit_action" ADD VALUE 'sticker_create';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'sticker_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'sticker_delete';--> statement-breakpoint
CREATE TABLE "guild_stickers" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"name" "citext" NOT NULL,
	"emoji" text NOT NULL,
	"description" text,
	"animated" boolean DEFAULT false NOT NULL,
	"user_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "sticker_id" bigint;--> statement-breakpoint
ALTER TABLE "guild_stickers" ADD CONSTRAINT "guild_stickers_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_stickers" ADD CONSTRAINT "guild_stickers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guild_stickers_guild_id_name_idx" ON "guild_stickers" USING btree ("guild_id","name");
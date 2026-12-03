-- Ajustes › Privacidad › «Quién puede enviarte mensajes directos» (docs/02, «Quién puede
-- escribirte»; octubre de 2026). Por defecto, todos: antes un DM solo se abría entre amigos.
CREATE TYPE "public"."direct_messages_from" AS ENUM('everyone', 'mutual_servers', 'friends');--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "direct_messages_from" "direct_messages_from" DEFAULT 'everyone' NOT NULL;

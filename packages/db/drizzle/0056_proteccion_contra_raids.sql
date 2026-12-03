-- La protección contra raids de cada servidor (docs/02, «Protección contra raids»; docs/07,
-- fila 18; 24 de octubre de 2026): el nivel de verificación para escribir, la antigüedad
-- mínima de cuenta para entrar, la alerta automática y la pausa de las entradas, en la fila
-- del servidor; y sus acciones en el registro de auditoría. Los servidores que ya había se
-- quedan como estaban (sin nivel, sin mínimo, sin alerta y sin pausa): los nuevos nacen con
-- la alerta encendida desde la aplicación, como la bienvenida.
CREATE TYPE "public"."guild_verification_level" AS ENUM('none', 'registered', 'email', 'account_age', 'member_age');--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'guild_safety_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'guild_joins_pause';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'guild_joins_resume';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'guild_raid_alert';--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "verification_level" "guild_verification_level" DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "min_account_age_seconds" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "raid_alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "joins_paused_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "joins_paused_by_alert" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD CONSTRAINT "guilds_min_account_age_check" CHECK ("guilds"."min_account_age_seconds" BETWEEN 0 AND 2592000);
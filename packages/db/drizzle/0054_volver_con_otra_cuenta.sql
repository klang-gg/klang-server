-- Volver con otra cuenta (docs/02, «signup_blocks»; octubre de 2026): desde las IP y los
-- dispositivos de quien tiene un ban o una suspensión de plataforma no se crean cuentas
-- mientras dure el bloqueo (30 días como mucho). Y la marca del dispositivo de cada sesión.
-- Al crearse no tiene ninguna fila; las sesiones abiertas se quedan sin dispositivo hasta su
-- próximo ticket del gateway.
CREATE TYPE "public"."signup_block_kind" AS ENUM('ip', 'device');--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'signup_block_lift';--> statement-breakpoint
CREATE TABLE "signup_blocks" (
	"id" bigint PRIMARY KEY NOT NULL,
	"kind" "signup_block_kind" NOT NULL,
	"value" text NOT NULL,
	"user_id" bigint NOT NULL,
	"sanction_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"lifted_at" timestamp with time zone,
	"lifted_by" bigint
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "device_id" text;--> statement-breakpoint
CREATE INDEX "signup_blocks_vigentes_idx" ON "signup_blocks" USING btree ("kind","value","expires_at") WHERE "signup_blocks"."lifted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "signup_blocks_sancion_valor_key" ON "signup_blocks" USING btree ("sanction_id","kind","value");--> statement-breakpoint
CREATE INDEX "signup_blocks_user_id_idx" ON "signup_blocks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "signup_blocks_expires_at_idx" ON "signup_blocks" USING btree ("expires_at");
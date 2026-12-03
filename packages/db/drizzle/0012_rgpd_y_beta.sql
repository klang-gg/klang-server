-- RGPD y beta cerrada (fase 9, docs/02): el borrado de la cuenta con plazo de gracia, los
-- índices para exportar y desligar los datos de una persona sin recorrer tablas, y los
-- códigos de la beta. El índice de adjuntos por quien sube (0011) pasa a llevar el id
-- para paginar por cursor.
ALTER TYPE "public"."staff_action" ADD VALUE 'beta_invite_create';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'beta_invite_revoke';--> statement-breakpoint
CREATE TABLE "beta_invites" (
	"id" bigint PRIMARY KEY NOT NULL,
	"code" varchar(16) NOT NULL,
	"note" text,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"uses" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" bigint,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "attachments_uploader_id_idx";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deletion_scheduled_for" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "beta_invites_code_key" ON "beta_invites" USING btree ("code");--> statement-breakpoint
CREATE INDEX "reactions_user_id_idx" ON "reactions" USING btree ("user_id","message_id");--> statement-breakpoint
CREATE INDEX "messages_author_id_id_idx" ON "messages" USING btree ("author_id","id") WHERE "messages"."author_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "users_deletion_scheduled_for_idx" ON "users" USING btree ("deletion_scheduled_for") WHERE "users"."deletion_scheduled_for" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "attachments_uploader_id_idx" ON "attachments" USING btree ("uploader_id","id");
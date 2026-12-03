-- Moderación de la plataforma (fase 6, docs/02): el equipo, los reportes, las sanciones de
-- plataforma, las investigaciones y el registro del equipo; y la 2FA de Better Auth.
CREATE TYPE "public"."report_reason" AS ENUM('spam', 'harassment', 'illegal', 'child_safety', 'self_harm', 'other');--> statement-breakpoint
CREATE TYPE "public"."report_status" AS ENUM('open', 'resolved', 'dismissed');--> statement-breakpoint
CREATE TYPE "public"."report_target_type" AS ENUM('message', 'user', 'guild', 'appeal');--> statement-breakpoint
CREATE TYPE "public"."sanction_type" AS ENUM('warning', 'suspension', 'ban', 'guild_suspension');--> statement-breakpoint
CREATE TYPE "public"."staff_action" AS ENUM('login', 'staff_update', 'report_view', 'report_resolve', 'report_dismiss', 'content_view', 'investigation_open', 'user_view', 'guild_view', 'sanction_create', 'sanction_revoke', 'message_remove', 'avatar_remove');--> statement-breakpoint
CREATE TYPE "public"."staff_role" AS ENUM('moderator', 'admin');--> statement-breakpoint
CREATE TABLE "investigations" (
	"id" bigint PRIMARY KEY NOT NULL,
	"staff_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_sanctions" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint,
	"guild_id" bigint,
	"type" "sanction_type" NOT NULL,
	"reason" text NOT NULL,
	"report_id" bigint,
	"created_by" bigint NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" bigint PRIMARY KEY NOT NULL,
	"reporter_id" bigint NOT NULL,
	"target_type" "report_target_type" NOT NULL,
	"target_user_id" bigint,
	"guild_id" bigint,
	"channel_id" bigint,
	"message_id" bigint,
	"sanction_id" bigint,
	"reason" "report_reason" NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"snapshot" jsonb,
	"priority" smallint NOT NULL,
	"status" "report_status" DEFAULT 'open' NOT NULL,
	"assigned_to" bigint,
	"resolution" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staff_audit_logs" (
	"id" bigint PRIMARY KEY NOT NULL,
	"staff_id" bigint NOT NULL,
	"action" "staff_action" NOT NULL,
	"target_type" text,
	"target_id" bigint,
	"reason" text,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "staff_members" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"role" "staff_role" NOT NULL,
	"created_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "two_factors" (
	"id" bigint PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" bigint NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"failed_verification_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "two_factor_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_members" ADD CONSTRAINT "staff_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_factors" ADD CONSTRAINT "two_factors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "investigations_staff_channel_idx" ON "investigations" USING btree ("staff_id","channel_id");--> statement-breakpoint
CREATE INDEX "platform_sanctions_user_id_idx" ON "platform_sanctions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "platform_sanctions_guild_id_idx" ON "platform_sanctions" USING btree ("guild_id");--> statement-breakpoint
CREATE INDEX "reports_cola_idx" ON "reports" USING btree ("status","priority","id");--> statement-breakpoint
CREATE INDEX "reports_target_user_id_idx" ON "reports" USING btree ("target_user_id");--> statement-breakpoint
CREATE INDEX "reports_reporter_id_idx" ON "reports" USING btree ("reporter_id");--> statement-breakpoint
CREATE INDEX "staff_audit_logs_staff_id_idx" ON "staff_audit_logs" USING btree ("staff_id","id");--> statement-breakpoint
CREATE INDEX "staff_audit_logs_target_idx" ON "staff_audit_logs" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "two_factors_user_id_idx" ON "two_factors" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "two_factors_secret_idx" ON "two_factors" USING btree ("secret");--> statement-breakpoint
-- El registro del equipo solo se añade: ni UPDATE ni DELETE, venga de donde venga.
CREATE OR REPLACE FUNCTION staff_audit_logs_inmutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'staff_audit_logs es de solo añadir: no se cambia ni se borra';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER staff_audit_logs_inmutable
  BEFORE UPDATE OR DELETE ON staff_audit_logs
  FOR EACH ROW EXECUTE FUNCTION staff_audit_logs_inmutable();--> statement-breakpoint
-- TRUNCATE no dispara triggers de fila: también se prohíbe.
CREATE TRIGGER staff_audit_logs_sin_truncate
  BEFORE TRUNCATE ON staff_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION staff_audit_logs_inmutable();

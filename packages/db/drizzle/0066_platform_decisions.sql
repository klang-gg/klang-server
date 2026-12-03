-- Klang 0.0.22: the staff's decisions and the 0.0.22 panel (docs/02, staff decisions and the
-- 0.0.22 panel; docs/18). Numbered 0066: the docs proposed 0064, which 0064 and 0065 (the
-- server mute and the session's two-factor) took first.
--
-- A 0.0.21 API keeps running next to this one while the deploy switches, so everything is
-- additive: new enum values, new types, new tables, nullable columns or columns with a default
-- (no table rewrite), checks every existing row passes, and nothing renamed that 0.0.21 reads.
-- The one change in shape is `investigations.channel_id`, which stops being NOT NULL: 0.0.21
-- never writes a row without it, and only the staff panel reads that table.
--
-- Postgres doesn't let a transaction use an enum value it adds (`ALTER TYPE … ADD VALUE`): the
-- backfill below only uses values that already existed or the types created here, and the
-- checks compare `type` as text.
--
-- Raw SQL on purpose: the backfill, the triggers that keep `staff_notes`
-- append-only, the index swap of `staff_audit_logs` without a window without index, and the
-- lock order.
--
-- Locks. Drizzle applies the pending migrations in one transaction, so every lock is held
-- until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.21 keeps running; deploying again retries it.
-- - The cold tables first (the staff's: reports, investigations, the audit log; a few
--   thousand rows in production, milliseconds each).
-- - Then, with a 1 s timeout of their own, the indexes on `relationships` and `sessions`: a
--   SHARE lock (reads go on, writes wait for the build), and the builds are the slow part.
-- - Last, with 500 ms, the two ACCESS EXCLUSIVE locks on tables every READY reads:
--   `platform_sanctions` (read on every IDENTIFY and on every miss of the session's account
--   state cache) and `guilds`. ACCESS EXCLUSIVE stops reads too, and it's held until the
--   commit: taken at the end, it's held only for its own statements (catalog changes, a
--   one-statement backfill over a few thousand rows, a small index), not for the index builds
--   above (the 0.0.22 review: before, `platform_sanctions` was locked before those builds and
--   every READY waited for them). The short wait matters as much: while this waits for a
--   reader, every new reader queues behind it; during the deploy's reconnect storm a longer
--   wait would stall READYs, and failing retries the deploy.
-- The order changed after 0066 was written but before it reached production; the resulting
-- schema is the same, so the databases that already applied it are valid as they are.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- 1. Types and enum values.
CREATE TYPE "public"."authority_notice" AS ENUM('sent', 'not_required');--> statement-breakpoint
CREATE TYPE "public"."decision_source" AS ENUM('report', 'staff_review', 'appeal');--> statement-breakpoint
CREATE TYPE "public"."decision_treatment" AS ENUM('standard', 'protected', 'restricted');--> statement-breakpoint
CREATE TYPE "public"."feature_limit_kind" AS ENUM('direct_messages', 'friend_requests', 'reports', 'purchases');--> statement-breakpoint
CREATE TYPE "public"."report_outcome" AS ENUM('content_removed', 'warning', 'restriction', 'other_action', 'no_violation', 'duplicate', 'decision_upheld', 'decision_reversed');--> statement-breakpoint
CREATE TYPE "public"."staff_note_target" AS ENUM('report', 'decision');--> statement-breakpoint
ALTER TYPE "public"."sanction_type" ADD VALUE 'content_removal';--> statement-breakpoint
ALTER TYPE "public"."sanction_type" ADD VALUE 'feature_limit';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'report_legal_hold';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'report_legal_hold_lift';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'staff_note_create';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'relationships_view';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'relationships_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'messages_delete_all';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'sessions_revoke';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'shared_accounts_view';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'guild_joins_pause';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'guild_joins_resume';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'platform_banner_create';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'platform_banner_cancel';--> statement-breakpoint
ALTER TYPE "public"."notification_type" ADD VALUE 'decision';--> statement-breakpoint

-- 2. The new tables.
CREATE TABLE "platform_banners" (
	"id" bigint PRIMARY KEY NOT NULL,
	"text" jsonb NOT NULL,
	"link_url" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_by" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" bigint,
	CONSTRAINT "platform_banners_window_check" CHECK ("platform_banners"."ends_at" > "platform_banners"."starts_at" AND "platform_banners"."ends_at" <= "platform_banners"."starts_at" + interval '14 days'),
	CONSTRAINT "platform_banners_text_check" CHECK ("platform_banners"."text" ? 'en'),
	CONSTRAINT "platform_banners_link_check" CHECK (char_length("platform_banners"."link_url") <= 500)
);
--> statement-breakpoint
CREATE INDEX "platform_banners_live_idx" ON "platform_banners" USING btree ("ends_at") WHERE "platform_banners"."cancelled_at" IS NULL;--> statement-breakpoint
CREATE TABLE "staff_notes" (
	"id" bigint PRIMARY KEY NOT NULL,
	"staff_id" bigint NOT NULL,
	"target_type" "staff_note_target" NOT NULL,
	"target_id" bigint NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "staff_notes_body_check" CHECK (char_length("staff_notes"."body") BETWEEN 1 AND 1000),
	CONSTRAINT "staff_notes_expiry_check" CHECK ("staff_notes"."expires_at" <= "staff_notes"."created_at" + interval '366 days')
);
--> statement-breakpoint
CREATE INDEX "staff_notes_target_idx" ON "staff_notes" USING btree ("target_type","target_id","id");--> statement-breakpoint
CREATE INDEX "staff_notes_expires_at_idx" ON "staff_notes" USING btree ("expires_at");--> statement-breakpoint
-- Only appended (docs/02, `staff_notes`): no UPDATE and no TRUNCATE for anyone, the owner
-- included; DELETE only of the ones already expired, so the API's hourly cleanup runs with its
-- own role and a live note can't be deleted by anyone.
CREATE FUNCTION staff_notes_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.expires_at <= now() THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'staff_notes is append-only: a note is never changed, and only deleted once it has expired';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER staff_notes_append_only
  BEFORE UPDATE OR DELETE ON staff_notes
  FOR EACH ROW EXECUTE FUNCTION staff_notes_append_only();--> statement-breakpoint
CREATE TRIGGER staff_notes_no_truncate
  BEFORE TRUNCATE ON staff_notes
  FOR EACH STATEMENT EXECUTE FUNCTION staff_notes_append_only();--> statement-breakpoint

-- 3. Reports: the outcome, duplicates, the comment and the legal hold.
ALTER TABLE "reports" ADD COLUMN "outcome" "report_outcome";--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "duplicate_of" bigint;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "public_comment" text;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "legal_hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "legal_hold_reason" text;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "legal_hold_by" bigint;--> statement-breakpoint
-- The old rows, with what they already meant: an appeal dismissed kept the decision, one
-- resolved reversed it; any other dismissed one found nothing. The other resolved ones stay
-- NULL ("resolved, before 0.0.22"): what was done isn't known.
UPDATE "reports" SET "outcome" = CASE
    WHEN "target_type" = 'appeal' AND "status" = 'dismissed' THEN 'decision_upheld'::report_outcome
    WHEN "target_type" = 'appeal' AND "status" = 'resolved' THEN 'decision_reversed'::report_outcome
    ELSE 'no_violation'::report_outcome
  END
  WHERE "status" = 'dismissed' OR ("target_type" = 'appeal' AND "status" = 'resolved');--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_duplicate_check" CHECK (("reports"."outcome" = 'duplicate') = ("reports"."duplicate_of" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_legal_hold_check" CHECK (("reports"."legal_hold_until" IS NULL) = ("reports"."legal_hold_reason" IS NULL));--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_public_comment_check" CHECK (char_length("reports"."public_comment") <= 1000);--> statement-breakpoint
CREATE INDEX "reports_duplicate_of_idx" ON "reports" USING btree ("duplicate_of") WHERE "reports"."duplicate_of" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "reports_open_target_user_idx" ON "reports" USING btree ("target_user_id") WHERE "reports"."status" = 'open';--> statement-breakpoint
CREATE INDEX "reports_resolved_at_idx" ON "reports" USING btree ("resolved_at") WHERE "reports"."resolved_at" IS NOT NULL;--> statement-breakpoint

-- 4. Investigations on an account.
ALTER TABLE "investigations" ALTER COLUMN "channel_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "investigations" ADD COLUMN "user_id" bigint;--> statement-breakpoint
ALTER TABLE "investigations" ADD CONSTRAINT "investigations_target_check" CHECK (("investigations"."channel_id" IS NULL) <> ("investigations"."user_id" IS NULL));--> statement-breakpoint
CREATE INDEX "investigations_staff_user_idx" ON "investigations" USING btree ("staff_id","user_id") WHERE "investigations"."user_id" IS NOT NULL;--> statement-breakpoint

-- 5. The audit log: by action, and the target's index with `id`. The new one is built under a
-- temporary name before the old one goes, so the panel never reads without an index.
CREATE INDEX "staff_audit_logs_action_idx" ON "staff_audit_logs" USING btree ("action","id");--> statement-breakpoint
CREATE INDEX "staff_audit_logs_target_id_idx" ON "staff_audit_logs" USING btree ("target_type","target_id","id");--> statement-breakpoint
DROP INDEX "staff_audit_logs_target_idx";--> statement-breakpoint
ALTER INDEX "staff_audit_logs_target_id_idx" RENAME TO "staff_audit_logs_target_idx";--> statement-breakpoint

-- 6. The hot tables' indexes, with a shorter wait (above).
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
CREATE INDEX "relationships_blocked_target_idx" ON "relationships" USING btree ("target_id") WHERE "relationships"."type" = 'blocked';--> statement-breakpoint
CREATE INDEX "relationships_user_type_created_idx" ON "relationships" USING btree ("user_id","type","created_at" DESC NULLS LAST,"target_id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "sessions_ip_address_idx" ON "sessions" USING btree ("ip_address") WHERE "sessions"."ip_address" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "sessions_device_id_idx" ON "sessions" USING btree ("device_id") WHERE "sessions"."device_id" IS NOT NULL;--> statement-breakpoint

-- 7. Last, what READY reads under ACCESS EXCLUSIVE, with the shortest wait (above). The
-- decision: `platform_sanctions` grows (docs/02, the decision).
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "reason_code" text;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "treatment" "decision_treatment" DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "source" "decision_source" DEFAULT 'staff_review' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "automated_detection" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "facts" jsonb;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "limits" "feature_limit_kind"[];--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "notice" jsonb;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "notice_locale" text;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "notice_recipient_id" bigint;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "notice_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "evidence_preserved" boolean;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "authority_notice" "authority_notice";--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD COLUMN "authority_reference" text;--> statement-breakpoint
-- The old rows: from a report if they carry one; to the person they're about (a server's
-- owner back then isn't known: NULL). No catalog code, facts or notice is invented for what
-- was decided with free text: the apps read `reason_code IS NULL` as "before 0.0.22". One
-- statement, so each row is written once.
UPDATE "platform_sanctions" SET
    "source" = CASE WHEN "report_id" IS NOT NULL THEN 'report'::decision_source ELSE "source" END,
    "notice_recipient_id" = "user_id"
  WHERE "report_id" IS NOT NULL OR "user_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_reason_code_check" CHECK ("platform_sanctions"."reason_code" ~ '^[a-z][a-z_]{2,39}$');--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_source_check" CHECK ("platform_sanctions"."source" <> 'report' OR "platform_sanctions"."report_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_limits_check" CHECK (("platform_sanctions"."type"::text = 'feature_limit') = ("platform_sanctions"."limits" IS NOT NULL AND cardinality("platform_sanctions"."limits") > 0));--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_limit_expiry_check" CHECK ("platform_sanctions"."type"::text <> 'feature_limit' OR "platform_sanctions"."expires_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_restricted_check" CHECK ("platform_sanctions"."treatment" <> 'restricted' OR ("platform_sanctions"."reason" = '' AND "platform_sanctions"."evidence_preserved" IS TRUE AND "platform_sanctions"."authority_notice" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "platform_sanctions" ADD CONSTRAINT "platform_sanctions_authority_reference_check" CHECK (char_length("platform_sanctions"."authority_reference") <= 200);--> statement-breakpoint
CREATE INDEX "platform_sanctions_recipient_idx" ON "platform_sanctions" USING btree ("notice_recipient_id","id" DESC NULLS LAST) WHERE "platform_sanctions"."notice_recipient_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "guilds" ADD COLUMN "joins_paused_by_staff" boolean DEFAULT false NOT NULL;

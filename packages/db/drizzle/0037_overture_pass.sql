CREATE TYPE "public"."overture_revoke_reason" AS ENUM('refund', 'staff', 'account_deleted');--> statement-breakpoint
CREATE TYPE "public"."overture_status" AS ENUM('active', 'revoked');--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'overture_revoke';--> statement-breakpoint
CREATE TABLE "gift_codes" (
	"code" varchar(16) PRIMARY KEY NOT NULL,
	"overture_number" smallint NOT NULL,
	"plan" "subscription_plan" DEFAULT 'plus' NOT NULL,
	"months" smallint DEFAULT 1 NOT NULL,
	"redeemed_by" bigint,
	"redeemed_at" timestamp with time zone,
	"plan_grant_id" bigint,
	"voided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "overture_counter" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"next_number" smallint DEFAULT 1 NOT NULL,
	CONSTRAINT "overture_counter_una_fila" CHECK ("overture_counter"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "overture_passes" (
	"number" smallint PRIMARY KEY NOT NULL,
	"user_id" bigint,
	"polar_order_id" text NOT NULL,
	"polar_customer_id" text NOT NULL,
	"amount" integer NOT NULL,
	"currency" text NOT NULL,
	"status" "overture_status" DEFAULT 'active' NOT NULL,
	"purchased_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" "overture_revoke_reason",
	"show_badge" boolean DEFAULT true NOT NULL,
	"show_on_founders" boolean DEFAULT false NOT NULL,
	"boosted_guild_id" bigint,
	"boosted_at" timestamp with time zone,
	CONSTRAINT "overture_passes_polarOrderId_unique" UNIQUE("polar_order_id"),
	CONSTRAINT "overture_passes_number" CHECK ("overture_passes"."number" between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "plan_grants" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "overture_badge" smallint;--> statement-breakpoint
ALTER TABLE "gift_codes" ADD CONSTRAINT "gift_codes_overture_number_overture_passes_number_fk" FOREIGN KEY ("overture_number") REFERENCES "public"."overture_passes"("number") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gift_codes" ADD CONSTRAINT "gift_codes_redeemed_by_users_id_fk" FOREIGN KEY ("redeemed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gift_codes" ADD CONSTRAINT "gift_codes_plan_grant_id_plan_grants_id_fk" FOREIGN KEY ("plan_grant_id") REFERENCES "public"."plan_grants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overture_passes" ADD CONSTRAINT "overture_passes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "overture_passes" ADD CONSTRAINT "overture_passes_boosted_guild_id_guilds_id_fk" FOREIGN KEY ("boosted_guild_id") REFERENCES "public"."guilds"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gift_codes_overture_number_idx" ON "gift_codes" USING btree ("overture_number");--> statement-breakpoint
CREATE UNIQUE INDEX "overture_passes_user_activo_key" ON "overture_passes" USING btree ("user_id") WHERE "overture_passes"."status" = 'active';--> statement-breakpoint
CREATE INDEX "overture_passes_boosted_guild_idx" ON "overture_passes" USING btree ("boosted_guild_id") WHERE "overture_passes"."status" = 'active' and "overture_passes"."boosted_guild_id" is not null;--> statement-breakpoint
CREATE INDEX "overture_passes_fundadores_idx" ON "overture_passes" USING btree ("show_on_founders","number") WHERE "overture_passes"."status" = 'active';--> statement-breakpoint
-- La fila del contador: el siguiente número libre empieza en el 1 (docs/02, «overture_counter»).
INSERT INTO "overture_counter" ("id", "next_number") VALUES (1, 1) ON CONFLICT DO NOTHING;

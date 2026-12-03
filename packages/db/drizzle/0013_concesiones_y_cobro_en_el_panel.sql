-- El cobro en el panel del equipo (docs/02): los planes que regala el equipo (plan_grants),
-- las acciones nuevas del registro del equipo y un índice de expresión para leer la
-- historia de una suscripción en processed_webhooks sin recorrer la tabla.
ALTER TYPE "public"."staff_action" ADD VALUE 'billing_view';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'subscription_cancel';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'subscription_revoke';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'order_refund';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'plan_grant_create';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'plan_grant_revoke';--> statement-breakpoint
CREATE TABLE "plan_grants" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint,
	"guild_id" bigint,
	"plan" "subscription_plan",
	"tier" smallint,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" bigint NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plan_grants_destino" CHECK (("plan_grants"."user_id" is not null and "plan_grants"."plan" is not null and "plan_grants"."guild_id" is null and "plan_grants"."tier" is null) or ("plan_grants"."guild_id" is not null and "plan_grants"."tier" in (1, 2) and "plan_grants"."user_id" is null and "plan_grants"."plan" is null))
);
--> statement-breakpoint
ALTER TABLE "plan_grants" ADD CONSTRAINT "plan_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plan_grants" ADD CONSTRAINT "plan_grants_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "plan_grants_user_id_idx" ON "plan_grants" USING btree ("user_id") WHERE "plan_grants"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "plan_grants_guild_id_idx" ON "plan_grants" USING btree ("guild_id") WHERE "plan_grants"."guild_id" is not null;--> statement-breakpoint
CREATE INDEX "plan_grants_expires_at_idx" ON "plan_grants" USING btree ("expires_at") WHERE "plan_grants"."ended_at" is null and "plan_grants"."expires_at" is not null;--> statement-breakpoint
CREATE INDEX "processed_webhooks_subscription_idx" ON "processed_webhooks" USING btree (coalesce("payload" #>> '{data,subscription_id}', "payload" #>> '{data,id}'),"received_at");
-- Temas de apariencia (docs/02, «Temas»): los temas de la gente, quién ha instalado cuál
-- y, en los ajustes, el tema puesto (uno de los nuestros o uno de la gente, nunca los dos),
-- tu color de acento, el tamaño de la letra y el radio de las esquinas.
--> statement-breakpoint
--> statement-breakpoint
CREATE TABLE "theme_installs" (
	"user_id" bigint NOT NULL,
	"theme_id" bigint NOT NULL,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "theme_installs_user_id_theme_id_pk" PRIMARY KEY("user_id","theme_id")
);
--> statement-breakpoint
CREATE TABLE "themes" (
	"id" bigint PRIMARY KEY NOT NULL,
	"owner_id" bigint NOT NULL,
	"name" text NOT NULL,
	"data" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"install_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "theme_preset" text;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "theme_id" bigint;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "ui_accent" integer;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "font_scale" smallint DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" ADD COLUMN "corner_radius" smallint DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "theme_installs" ADD CONSTRAINT "theme_installs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "theme_installs" ADD CONSTRAINT "theme_installs_theme_id_themes_id_fk" FOREIGN KEY ("theme_id") REFERENCES "public"."themes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "themes" ADD CONSTRAINT "themes_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "theme_installs_theme_id_idx" ON "theme_installs" USING btree ("theme_id");--> statement-breakpoint
CREATE INDEX "themes_owner_id_id_idx" ON "themes" USING btree ("owner_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "themes_published_id_idx" ON "themes" USING btree ("id" DESC NULLS LAST) WHERE "themes"."published_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_theme_id_themes_id_fk" FOREIGN KEY ("theme_id") REFERENCES "public"."themes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_settings_theme_id_idx" ON "user_settings" USING btree ("theme_id") WHERE "user_settings"."theme_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_un_solo_tema" CHECK ("user_settings"."theme_preset" IS NULL OR "user_settings"."theme_id" IS NULL);
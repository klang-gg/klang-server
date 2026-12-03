-- Vistas previas de enlaces y GIFs guardados (docs/02, docs/00; octubre de 2026).
-- messages.embeds: las vistas previas de los enlaces de cada mensaje, NULL mientras no se
-- han calculado. Sin valor por defecto, añadirla a la tabla particionada no reescribe nada.
-- gif_favorites: los GIFs que cada persona se guarda (500 como mucho).
CREATE TABLE "gif_favorites" (
	"user_id" bigint NOT NULL,
	"gif_id" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"url" text NOT NULL,
	"preview" text NOT NULL,
	"poster" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gif_favorites_user_id_gif_id_pk" PRIMARY KEY("user_id","gif_id")
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "embeds" jsonb;--> statement-breakpoint
ALTER TABLE "gif_favorites" ADD CONSTRAINT "gif_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gif_favorites_user_id_created_at_idx" ON "gif_favorites" USING btree ("user_id","created_at" DESC NULLS LAST);
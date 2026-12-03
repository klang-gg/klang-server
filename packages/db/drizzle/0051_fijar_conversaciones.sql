-- Fijar conversaciones (docs/02, «Fijar conversaciones»): desde cuándo tiene esta persona un
-- MD o un grupo fijado arriba de su lista. NULL, sin fijar; nadie lo tiene al desplegar.
ALTER TABLE "guild_members" ADD COLUMN "pinned_at" timestamp with time zone;--> statement-breakpoint
-- El tope de las fijadas (diez por persona) se cuenta por aquí. Al crearse no tiene ninguna fila.
CREATE INDEX "guild_members_pinned_idx" ON "guild_members" USING btree ("user_id") WHERE "guild_members"."pinned_at" IS NOT NULL;

-- Cerrar un MD (docs/02, «Cerrar un MD»): desde cuándo lo tiene cerrado esta persona. NULL
-- es abierto. Solo en MDs; la fila no se borra, porque un MD es de dos y la fila dice de quiénes.
ALTER TABLE "guild_members" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
-- Un grupo pasa a quien lleva más tiempo dentro cuando sale el dueño (docs/02, «Grupos: el
-- dueño y quién queda»). Hasta ahora se quedaba sin dueño: a los que ya estaban así se les
-- da el suyo con la misma regla, para que no haya dos clases de grupo. Los que no tienen a
-- nadie dentro se quedan como están.
UPDATE "guilds" AS "g"
SET "owner_id" = (
  SELECT "m"."user_id" FROM "guild_members" AS "m"
  WHERE "m"."guild_id" = "g"."id"
  ORDER BY "m"."joined_at", "m"."user_id"
  LIMIT 1
)
WHERE "g"."type" = 'group' AND "g"."owner_id" IS NULL;

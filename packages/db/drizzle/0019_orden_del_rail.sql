-- El orden del raíl es de cada persona (docs/02, `guild_members.rail_position`). NULL es
-- «aún no lo ha colocado»: va arriba, el más reciente primero, como en Discord.
ALTER TABLE "guild_members" ADD COLUMN "rail_position" integer;--> statement-breakpoint
-- Hasta ahora el raíl salía por orden de entrada, el primero arriba y cada uno nuevo al
-- final. Se guarda ese orden tal cual para que nadie vea su raíl dar la vuelta al
-- desplegar; a partir de aquí, lo nuevo entra por arriba.
UPDATE "guild_members" AS "gm"
SET "rail_position" = "orden"."posicion"
FROM (
  SELECT "m"."guild_id", "m"."user_id",
    (row_number() OVER (PARTITION BY "m"."user_id" ORDER BY "m"."joined_at", "m"."guild_id") - 1)::integer AS "posicion"
  FROM "guild_members" AS "m"
  INNER JOIN "guilds" AS "g" ON "g"."id" = "m"."guild_id"
  WHERE "g"."type" = 'server'
) AS "orden"
WHERE "gm"."guild_id" = "orden"."guild_id" AND "gm"."user_id" = "orden"."user_id";

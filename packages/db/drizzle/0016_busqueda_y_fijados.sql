-- Buscar y fijar mensajes (octubre de 2026, docs/02 «Búsqueda» y «Fijados», docs/04).
--
-- 1. La configuración de texto de la búsqueda: `simple` (sin raíces ni palabras vacías:
--    la gente busca en español, en inglés y en lo que sea, y una raíz de un idioma
--    estropea los demás) pasando antes por `unaccent`, para que «cancion» encuentre
--    «canción». Si la imagen de Postgres no trae `unaccent`, se queda en `simple` y la
--    búsqueda sigue funcionando, solo que distingue tildes. `btree_gin` deja meter el
--    servidor (un bigint) en el mismo índice GIN que las palabras.
-- 2. Los fijados: la columna y su índice parcial.
-- 3. El índice de la búsqueda. Sobre la tabla particionada: Postgres lo crea en cada
--    partición que ya existe y en cada una que se cree después (también las del cron,
--    `create_messages_partition`), con el mismo nombre de base.
-- 4. PIN_MESSAGES (bit 14) a quien ya tenía MANAGE_MESSAGES (bit 2), que era quien
--    fijaba según docs/04: separarlos no le quita ni le da nada a nadie.
CREATE EXTENSION IF NOT EXISTS btree_gin;--> statement-breakpoint
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS unaccent;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'Sin la extensión unaccent: la búsqueda distinguirá las tildes (%).', SQLERRM;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM pg_ts_config
    WHERE cfgname = 'klang_busqueda' AND cfgnamespace = 'public'::regnamespace
  ) THEN
    CREATE TEXT SEARCH CONFIGURATION public.klang_busqueda (COPY = pg_catalog.simple);
    -- Solo las palabras con letras que no son ASCII pueden llevar tildes; las ASCII
    -- (`asciiword`…) se quedan en `simple` tal cual.
    IF EXISTS (SELECT 1 FROM pg_ts_dict WHERE dictname = 'unaccent') THEN
      ALTER TEXT SEARCH CONFIGURATION public.klang_busqueda
        ALTER MAPPING FOR word, hword, hword_part, numword, numhword, hword_numpart
        WITH unaccent, pg_catalog.simple;
    END IF;
  END IF;
END
$$;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "pinned_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "messages_pinned_idx" ON "messages" USING btree ("channel_id","pinned_at" DESC NULLS LAST) WHERE "messages"."pinned_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_busqueda_idx" ON "messages" USING gin ("guild_id",to_tsvector('public.klang_busqueda'::regconfig, "content")) WHERE "messages"."deleted_at" IS NULL;--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" | 16384 WHERE "permissions" & 4 <> 0;--> statement-breakpoint
UPDATE "channel_overwrites" SET "allow" = "allow" | 16384 WHERE "allow" & 4 <> 0;--> statement-breakpoint
UPDATE "channel_overwrites" SET "deny" = "deny" | 16384 WHERE "deny" & 4 <> 0;

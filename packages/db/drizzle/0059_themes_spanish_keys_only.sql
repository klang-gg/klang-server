-- Klang 0.0.20: a theme's data goes back to the Spanish names only (docs/17, «Lo que se
-- guarda o viaja entre versiones»).
--
-- 0058 added the English names next to the Spanish ones in themes.data, but 0.0.19 reads a
-- theme with strict schemas (z.strictObject): a row with any unknown key is a theme it can't
-- read. Its API dropped it from the gallery and from «my themes», answered 404 and, on
-- editing or deleting it, lost the background image (left orphaned in R2); its web couldn't
-- apply it nor save it. So during 0.0.20 a theme is stored, sent and received with the
-- Spanish names only (apps/api/src/legacy-stored.ts, storedThemeData), and 0.0.20 reads
-- either (readThemeData). This takes out the English names 0058 added, and any that a 0.0.20
-- API wrote before this fix (in its dual form).
--
-- Only themes.data: the other tables 0058 touched aren't read with strict schemas.
-- Idempotent: a row without English names doesn't match the WHERE, and a second run finds
-- none. Raw SQL on purpose, like 0058: jsonb at any depth.
DROP FUNCTION IF EXISTS klang_spanish_keys_only(jsonb, jsonb);
--> statement-breakpoint
CREATE FUNCTION klang_spanish_keys_only(input jsonb, renames jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  result jsonb;
  entry record;
  target text;
BEGIN
  IF jsonb_typeof(input) = 'array' THEN
    SELECT coalesce(jsonb_agg(klang_spanish_keys_only(e.item, renames) ORDER BY e.position), '[]'::jsonb)
      INTO result
      FROM jsonb_array_elements(input) WITH ORDINALITY AS e(item, position);
    RETURN result;
  END IF;
  IF jsonb_typeof(input) IS DISTINCT FROM 'object' THEN
    RETURN input;
  END IF;
  result := '{}'::jsonb;
  FOR entry IN SELECT e.k, e.v FROM jsonb_each(input) AS e(k, v) LOOP
    target := renames ->> entry.k;
    IF target IS NULL THEN
      result := result || jsonb_build_object(entry.k, klang_spanish_keys_only(entry.v, renames));
    ELSIF NOT (input ? target) THEN
      -- Only the English name (it shouldn't happen: 0.0.20 always wrote both): it takes the
      -- Spanish one.
      result := result || jsonb_build_object(target, klang_spanish_keys_only(entry.v, renames));
    END IF;
    -- With both, the English one goes: the Spanish one has the same value.
  END LOOP;
  RETURN result;
END;
$$;
--> statement-breakpoint
-- themes.data (English → Spanish: THEME_LEGACY_KEYS, packages/shared/src/legacy/wire.ts)
UPDATE "themes"
  SET "data" = klang_spanish_keys_only("data", '{"colors":"colores","gradient":"degradado","angle":"angulo","background":"fondo","visibility":"visibilidad","blur":"desenfoque"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(colors|gradient|angle|background|visibility|blur)"';
--> statement-breakpoint
DROP FUNCTION klang_spanish_keys_only(jsonb, jsonb);

-- Klang 0.0.20: the Spanish keys of what's stored in jsonb get their English name too
-- (docs/17, «Lo que se guarda o viaja entre versiones», rule 2).
--
-- Raw SQL on purpose: it's a data migration over jsonb at any depth, which
-- Drizzle can't express; a recursive function walks each value once, in the database,
-- instead of bringing every row to Node and back.
--
-- staff_audit_logs.details is left alone: that table is append-only on purpose (its trigger
-- refuses any UPDATE: the staff's audit log can't be rewritten, not even by a migration). Its
-- old rows keep the Spanish keys and the API reads them with the English ones
-- (apps/api/src/legacy-stored.ts, readStaffDetails).
--
-- It only ADDS the English names, next to the Spanish ones: the API of 0.0.19 keeps running
-- while 0.0.20 deploys (the deploy runs this before switching), and it must still find its
-- names; going back to 0.0.19 works too. 0.0.20 reads the English names (or the Spanish ones
-- of a row written by 0.0.19 meanwhile) and writes both. In 0.0.21, another migration copies
-- what's left and removes the Spanish names (docs/07).
DROP FUNCTION IF EXISTS klang_with_english_keys(jsonb, jsonb);
--> statement-breakpoint
CREATE FUNCTION klang_with_english_keys(input jsonb, renames jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  result jsonb;
  entry record;
  target text;
BEGIN
  IF jsonb_typeof(input) = 'array' THEN
    SELECT coalesce(jsonb_agg(klang_with_english_keys(e.item, renames) ORDER BY e.position), '[]'::jsonb)
      INTO result
      FROM jsonb_array_elements(input) WITH ORDINALITY AS e(item, position);
    RETURN result;
  END IF;
  IF jsonb_typeof(input) IS DISTINCT FROM 'object' THEN
    RETURN input;
  END IF;
  result := '{}'::jsonb;
  FOR entry IN SELECT e.k, e.v FROM jsonb_each(input) AS e(k, v) LOOP
    result := result || jsonb_build_object(entry.k, klang_with_english_keys(entry.v, renames));
  END LOOP;
  FOR entry IN SELECT e.k, e.v FROM jsonb_each(input) AS e(k, v) LOOP
    target := renames ->> entry.k;
    IF target IS NOT NULL AND NOT (input ? target) THEN
      result := result || jsonb_build_object(target, klang_with_english_keys(entry.v, renames));
    END IF;
  END LOOP;
  RETURN result;
END;
$$;
--> statement-breakpoint
-- notifications.data
UPDATE "notifications"
  SET "data" = klang_with_english_keys("data", '{"extracto":"excerpt","canal":"channel","servidor":"server","motivo":"reason","estado":"status","recurso":"appeal"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(extracto|canal|servidor|motivo|estado|recurso)"';
--> statement-breakpoint
-- themes.data
UPDATE "themes"
  SET "data" = klang_with_english_keys("data", '{"colores":"colors","degradado":"gradient","angulo":"angle","fondo":"background","visibilidad":"visibility","desenfoque":"blur"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(colores|degradado|angulo|fondo|visibilidad|desenfoque)"';
--> statement-breakpoint
-- audit_logs.changes
UPDATE "audit_logs"
  SET "changes" = klang_with_english_keys("changes", '{"antes":"before","despues":"after","campos":"fields","icono":"icon","rol":"role","motivo":"reason","enlacePersonalizado":"customInvite","nombre":"name","descripcion":"description","estado":"status","descubrir":"discovery","regla":"rule","canal":"channel","apodo":"nickname","mensaje":"message","editado":"edited","hasta":"until","entradas":"joins","ventana":"window","origen":"origin","fuente":"source","plantilla":"template","canales":"channels"}'::jsonb)
  WHERE "changes" IS NOT NULL AND "changes"::text ~ '"(antes|despues|campos|icono|rol|motivo|enlacePersonalizado|nombre|descripcion|estado|descubrir|regla|canal|apodo|mensaje|editado|hasta|entradas|ventana|origen|fuente|plantilla|canales)"';
--> statement-breakpoint
-- reports.snapshot
UPDATE "reports"
  SET "snapshot" = klang_with_english_keys("snapshot", '{"mensajes":"messages","reportado":"reported","usuario":"user","servidor":"server","descubrir":"discovery"}'::jsonb)
  WHERE "snapshot" IS NOT NULL AND "snapshot"::text ~ '"(mensajes|reportado|usuario|servidor|descubrir)"';
--> statement-breakpoint
DROP FUNCTION klang_with_english_keys(jsonb, jsonb);

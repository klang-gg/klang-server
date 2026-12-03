-- Klang 0.0.21: what's stored in jsonb keeps only its English keys (docs/17, the English
-- renaming; docs/07, dropping the Spanish aliases, step 1).
--
-- 0058 added the English names next to the Spanish ones and 0.0.20 wrote both. This finishes
-- the job, with the same rule as 0.0.20's reading (fromLegacyKeys): a Spanish key whose English
-- name is there too is dropped (the English one wins); one alone (a row written by 0.0.19 while
-- 0.0.20 deployed, or a theme, which 0.0.20 stored in Spanish only) takes its English name.
--
-- themes.data goes fully English too: 0.0.20 reads either name (readThemeData). The 0.0.20 API
-- still running while this one deploys keeps writing themes in Spanish only, so 0.0.21 keeps
-- reading the Spanish names of a theme until 0.0.22, whose migration converts what was written
-- meanwhile (docs/07, «La trampa de la 0.0.21»). The rows of the other three tables that it
-- writes meanwhile carry both names, which 0.0.21 reads as they are.
--
-- staff_audit_logs.details is left alone: the table is append-only (its trigger refuses any
-- UPDATE). The API reads its old rows with the English names (readStaffDetails), for good.
--
-- Raw SQL on purpose, like 0058: jsonb at any depth, walked once in the
-- database. Idempotent: a row without Spanish keys doesn't match the WHERE. It costs what 0058
-- did (docs/17, how long a jsonb migration locks): under a second at production's size.
--
-- Each UPDATE locks the rows it rewrites until the end of the transaction, which drizzle shares
-- with 0062: a 0.0.20 API marking one of those notifications read waits until the commit. So
-- `lock_timeout`, for both migrations (SET LOCAL lasts until the commit): a statement that waits
-- more than 5 s for a lock fails the migration, the preDeploy stops and 0.0.20 keeps running;
-- deploying again retries it. 0062 orders its own statements by how long they can wait.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DROP FUNCTION IF EXISTS klang_english_keys_only(jsonb, jsonb);
--> statement-breakpoint
CREATE FUNCTION klang_english_keys_only(input jsonb, renames jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  result jsonb;
  entry record;
  target text;
BEGIN
  IF jsonb_typeof(input) = 'array' THEN
    SELECT coalesce(jsonb_agg(klang_english_keys_only(e.item, renames) ORDER BY e.position), '[]'::jsonb)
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
      result := result || jsonb_build_object(entry.k, klang_english_keys_only(entry.v, renames));
    ELSIF NOT (input ? target) THEN
      -- Only the Spanish name: it takes the English one.
      result := result || jsonb_build_object(target, klang_english_keys_only(entry.v, renames));
    END IF;
    -- With both, the Spanish one goes: the English one wins (as 0.0.20 read it).
  END LOOP;
  RETURN result;
END;
$$;
--> statement-breakpoint
-- notifications.data
UPDATE "notifications"
  SET "data" = klang_english_keys_only("data", '{"extracto":"excerpt","canal":"channel","servidor":"server","motivo":"reason","estado":"status","recurso":"appeal"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(extracto|canal|servidor|motivo|estado|recurso)"';
--> statement-breakpoint
-- themes.data
UPDATE "themes"
  SET "data" = klang_english_keys_only("data", '{"colores":"colors","degradado":"gradient","angulo":"angle","fondo":"background","visibilidad":"visibility","desenfoque":"blur"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(colores|degradado|angulo|fondo|visibilidad|desenfoque)"';
--> statement-breakpoint
-- audit_logs.changes
UPDATE "audit_logs"
  SET "changes" = klang_english_keys_only("changes", '{"antes":"before","despues":"after","campos":"fields","icono":"icon","rol":"role","motivo":"reason","enlacePersonalizado":"customInvite","nombre":"name","descripcion":"description","estado":"status","descubrir":"discovery","regla":"rule","canal":"channel","apodo":"nickname","mensaje":"message","editado":"edited","hasta":"until","entradas":"joins","ventana":"window","origen":"origin","fuente":"source","plantilla":"template","canales":"channels"}'::jsonb)
  WHERE "changes" IS NOT NULL AND "changes"::text ~ '"(antes|despues|campos|icono|rol|motivo|enlacePersonalizado|nombre|descripcion|estado|descubrir|regla|canal|apodo|mensaje|editado|hasta|entradas|ventana|origen|fuente|plantilla|canales)"';
--> statement-breakpoint
-- reports.snapshot
UPDATE "reports"
  SET "snapshot" = klang_english_keys_only("snapshot", '{"mensajes":"messages","reportado":"reported","usuario":"user","servidor":"server","descubrir":"discovery"}'::jsonb)
  WHERE "snapshot" IS NOT NULL AND "snapshot"::text ~ '"(mensajes|reportado|usuario|servidor|descubrir)"';
--> statement-breakpoint
DROP FUNCTION klang_english_keys_only(jsonb, jsonb);

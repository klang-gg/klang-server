-- Klang 0.0.22: the last step of the English renaming in the database (docs/17, the English
-- renaming; docs/07, dropping the Spanish aliases). Written by hand: drizzle-kit would drop and
-- recreate the search index (a GIN over every message) and the stats' primary keys, and drop
-- `serie`, which a 0.0.21 API still names (below).
--
-- A 0.0.21 API keeps running next to this one while the deploy switches, so nothing it uses may
-- break:
--
-- - The stats' `serie`: the trigger that copied it into `series` (0062) goes, the primary key
--   moves to `series` (the unique index 0.0.21's `ON CONFLICT` already uses becomes it) and
--   `serie` stops being NOT NULL. The column itself stays one more version: 0.0.21 inserts
--   with Drizzle, which lists every column of its schema (`serie` among them, as DEFAULT), and
--   without the column its stats flush would fail until it stops. Nobody reads it now.
--   TODO(0.0.23): drop the column, by hand (the schema snapshot already lacks it).
-- - The search configuration `klang_busqueda` → `klang_search`. 0.0.21 uses it by its OID
--   (search.ts) and the index stores the OID, so the rename changes nothing for either.
-- - The jsonb keys: the themes 0.0.20 wrote in Spanish only while 0.0.21 deployed, and the
--   Spanish keys of what it wrote in dual form in the other three tables. Same function and
--   rule as 0061 (the English one wins). 0.0.21 reads either.
-- - The unnamed groups' channel that 0.0.20 created as `grupo` meanwhile: `group` (as 0062).
-- - The check constraints of `user_settings` and `plan_grants`, which 0062 left in Spanish:
--   no code names them.
--
-- Raw SQL on purpose: a trigger, a primary key moved onto an index, a rename of
-- a text search configuration, a jsonb rewrite and constraint renames.
--
-- Locks (docs/17, how long a migration locks). Drizzle applies the pending migrations in one
-- transaction, so every lock is held until the end:
-- - `lock_timeout`: a statement that waits more than 5 s for a lock fails the migration, the
--   preDeploy stops and 0.0.21 keeps running; deploying again retries it.
-- - The waits that can be long go first: the stats tables (ACCESS EXCLUSIVE, behind the stats
--   panels' queries; a few thousand rows in production, milliseconds). Then what blocks no
--   reads or writes: the search configuration (no table lock) and the row rewrites (only the
--   rows they change, a handful in production). Last, the two renames that need ACCESS
--   EXCLUSIVE on tables every READY reads, with a 1 s timeout of their own: during the deploy's
--   reconnect storm a longer wait would stall READYs behind it; failing retries the deploy.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- The stats: `series` alone (above).
DROP TRIGGER "stats_daily_series_sync" ON "stats_daily";--> statement-breakpoint
DROP TRIGGER "stats_hourly_series_sync" ON "stats_hourly";--> statement-breakpoint
DROP FUNCTION stats_series_sync();--> statement-breakpoint
ALTER TABLE "stats_daily" DROP CONSTRAINT "stats_daily_guild_id_serie_day_target_id_user_id_pk";--> statement-breakpoint
ALTER TABLE "stats_daily" ADD CONSTRAINT "stats_daily_guild_id_series_day_target_id_user_id_pk" PRIMARY KEY USING INDEX "stats_daily_series_key";--> statement-breakpoint
ALTER TABLE "stats_daily" ALTER COLUMN "serie" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stats_hourly" DROP CONSTRAINT "stats_hourly_guild_id_serie_hour_target_id_pk";--> statement-breakpoint
ALTER TABLE "stats_hourly" ADD CONSTRAINT "stats_hourly_guild_id_series_hour_target_id_pk" PRIMARY KEY USING INDEX "stats_hourly_series_key";--> statement-breakpoint
ALTER TABLE "stats_hourly" ALTER COLUMN "serie" DROP NOT NULL;--> statement-breakpoint

-- The search configuration (migration 0016). The index keeps it by OID: nothing to rebuild.
ALTER TEXT SEARCH CONFIGURATION "klang_busqueda" RENAME TO "klang_search";--> statement-breakpoint

-- The jsonb keys (above), with 0061's function.
DROP FUNCTION IF EXISTS klang_english_keys_only(jsonb, jsonb);--> statement-breakpoint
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
    -- With both, the Spanish one goes: the English one wins.
  END LOOP;
  RETURN result;
END;
$$;
--> statement-breakpoint
-- themes.data
UPDATE "themes"
  SET "data" = klang_english_keys_only("data", '{"colores":"colors","degradado":"gradient","angulo":"angle","fondo":"background","visibilidad":"visibility","desenfoque":"blur"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(colores|degradado|angulo|fondo|visibilidad|desenfoque)"';
--> statement-breakpoint
-- reports.snapshot
UPDATE "reports"
  SET "snapshot" = klang_english_keys_only("snapshot", '{"mensajes":"messages","reportado":"reported","usuario":"user","servidor":"server","descubrir":"discovery"}'::jsonb)
  WHERE "snapshot" IS NOT NULL AND "snapshot"::text ~ '"(mensajes|reportado|usuario|servidor|descubrir)"';
--> statement-breakpoint
-- audit_logs.changes
UPDATE "audit_logs"
  SET "changes" = klang_english_keys_only("changes", '{"antes":"before","despues":"after","campos":"fields","icono":"icon","rol":"role","motivo":"reason","enlacePersonalizado":"customInvite","nombre":"name","descripcion":"description","estado":"status","descubrir":"discovery","regla":"rule","canal":"channel","apodo":"nickname","mensaje":"message","editado":"edited","hasta":"until","entradas":"joins","ventana":"window","origen":"origin","fuente":"source","plantilla":"template","canales":"channels"}'::jsonb)
  WHERE "changes" IS NOT NULL AND "changes"::text ~ '"(antes|despues|campos|icono|rol|motivo|enlacePersonalizado|nombre|descripcion|estado|descubrir|regla|canal|apodo|mensaje|editado|hasta|entradas|ventana|origen|fuente|plantilla|canales)"';
--> statement-breakpoint
-- notifications.data (the busiest of the four: marking one read waits for its row until the end)
UPDATE "notifications"
  SET "data" = klang_english_keys_only("data", '{"extracto":"excerpt","canal":"channel","servidor":"server","motivo":"reason","estado":"status","recurso":"appeal"}'::jsonb)
  WHERE "data" IS NOT NULL AND "data"::text ~ '"(extracto|canal|servidor|motivo|estado|recurso)"';
--> statement-breakpoint
DROP FUNCTION klang_english_keys_only(jsonb, jsonb);--> statement-breakpoint

-- A group's text channel without a name (as 0062).
UPDATE "channels" SET "name" = 'group'
  FROM "guilds"
  WHERE "channels"."guild_id" = "guilds"."id"
    AND "guilds"."type" = 'group'
    AND "guilds"."name" IS NULL
    AND "channels"."name" = 'grupo';--> statement-breakpoint

-- Last, the tables every READY reads (above): a shorter wait, then ACCESS EXCLUSIVE for the
-- milliseconds left until the commit.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "plan_grants" RENAME CONSTRAINT "plan_grants_destino" TO "plan_grants_target";--> statement-breakpoint
ALTER TABLE "user_settings" RENAME CONSTRAINT "user_settings_un_solo_tema" TO "user_settings_single_theme";

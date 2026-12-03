-- Klang 0.0.21: the Postgres objects that were still named in Spanish (docs/17, the Postgres
-- objects). Written by hand: drizzle-kit would drop and recreate each index (the search one is
-- a GIN over every message) where a rename is enough.
--
-- A 0.0.20 API keeps running next to this one while the deploy switches, so nothing it uses by
-- name may disappear:
--
-- - Indexes, constraints, triggers and functions: renamed. No code uses their names.
-- - The search text configuration (`klang_busqueda`): it stays. 0.0.20 names it in its queries;
--   0.0.21 uses it by its OID (search.ts), so 0.0.22 can rename it to `klang_search` without a
--   0.0.21 API that's still running noticing.
-- - The `serie` column of the stats: expand now, contract in 0.0.22. A `series` column next to
--   it, filled from it, a trigger that keeps both equal whoever writes (0.0.20 writes `serie`,
--   0.0.21 `series`) and a unique index on `series` for 0.0.21's `ON CONFLICT`. 0.0.22 drops
--   the trigger and `serie`, and turns the unique index into the primary key.
-- - A group's text channel without a name was created as `grupo`: now `group`. Nobody reads
--   that name (the group is named after its members); the rows written by 0.0.20 while this
--   deploys keep `grupo`, which 0.0.22's migration converts.
--
-- Raw SQL on purpose: renames, a trigger and a backfill. The stats tables are a
-- few thousand rows in production: the backfill and the unique indexes take milliseconds.
--
-- Locks. Drizzle applies 0061 and this one in one transaction, so every lock taken is held until
-- the end. Hence (docs/17, how long a migration locks):
-- - `lock_timeout` (set in 0061 too, which goes first): a statement that waits more than 5 s for
--   a lock fails the migration, the preDeploy stops and 0.0.20 keeps running; it's retried by
--   deploying again. Without it, a waiting ACCESS EXCLUSIVE queues every query behind it.
-- - The waits that can be long go first: the stats tables (ACCESS EXCLUSIVE to add the column,
--   behind the stats panels' queries). Then what takes no lock that blocks reads or writes (the
--   functions; an index rename takes SHARE UPDATE EXCLUSIVE). The renames that need ACCESS
--   EXCLUSIVE on a table go last, so it's held for milliseconds.
-- - The cosmetic renames of tables every READY reads (the `user_settings` and `plan_grants`
--   check constraints) wait for 0.0.22: an ACCESS EXCLUSIVE there during the reconnect storm of
--   a deploy would stall READYs for nothing.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint

-- The stats' `serie` → `series`, expanded (above).
ALTER TABLE "stats_daily" ADD COLUMN "series" smallint;--> statement-breakpoint
ALTER TABLE "stats_hourly" ADD COLUMN "series" smallint;--> statement-breakpoint
UPDATE "stats_daily" SET "series" = "serie";--> statement-breakpoint
UPDATE "stats_hourly" SET "series" = "serie";--> statement-breakpoint
CREATE FUNCTION stats_series_sync() RETURNS trigger AS $$
BEGIN
  -- TODO(0.0.22): dropped with `serie`.
  IF NEW.series IS NULL THEN
    NEW.series := NEW.serie;
  END IF;
  IF NEW.serie IS NULL THEN
    NEW.serie := NEW.series;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "stats_daily_series_sync" BEFORE INSERT OR UPDATE ON "stats_daily"
  FOR EACH ROW EXECUTE FUNCTION stats_series_sync();--> statement-breakpoint
CREATE TRIGGER "stats_hourly_series_sync" BEFORE INSERT OR UPDATE ON "stats_hourly"
  FOR EACH ROW EXECUTE FUNCTION stats_series_sync();--> statement-breakpoint
ALTER TABLE "stats_daily" ALTER COLUMN "series" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "stats_hourly" ALTER COLUMN "series" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "stats_daily_series_key" ON "stats_daily" USING btree ("guild_id","series","day","target_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stats_hourly_series_key" ON "stats_hourly" USING btree ("guild_id","series","hour","target_id");--> statement-breakpoint

-- A group's text channel without a name.
UPDATE "channels" SET "name" = 'group'
  FROM "guilds"
  WHERE "channels"."guild_id" = "guilds"."id"
    AND "guilds"."type" = 'group'
    AND "guilds"."name" IS NULL
    AND "channels"."name" = 'grupo';--> statement-breakpoint

-- The messages partitions' function (migration 0002), with its message in English.
CREATE OR REPLACE FUNCTION create_messages_partition(month_start date) RETURNS text AS $$
DECLARE
  snowflake_epoch_ms constant bigint := 1735689600000;
  next_month date := (month_start + interval '1 month')::date;
  from_id bigint;
  to_id bigint;
  partition_name text := 'messages_' || to_char(month_start, 'YYYY_MM');
BEGIN
  from_id := ((extract(epoch from (month_start::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint
              - snowflake_epoch_ms) << 22;
  to_id := ((extract(epoch from (next_month::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint
            - snowflake_epoch_ms) << 22;

  IF from_id < 0 THEN
    RAISE EXCEPTION 'The month % is before the snowflakes'' EPOCH.', month_start;
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF messages FOR VALUES FROM (%s) TO (%s)',
    partition_name, from_id, to_id
  );

  RETURN partition_name;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- Indexes.
ALTER INDEX "messages_busqueda_idx" RENAME TO "messages_search_idx";--> statement-breakpoint
ALTER INDEX "notifications_sin_leer_idx" RENAME TO "notifications_unread_idx";--> statement-breakpoint
ALTER INDEX "reports_cola_idx" RENAME TO "reports_queue_idx";--> statement-breakpoint
ALTER INDEX "signup_blocks_vigentes_idx" RENAME TO "signup_blocks_active_idx";--> statement-breakpoint
ALTER INDEX "signup_blocks_sancion_valor_key" RENAME TO "signup_blocks_sanction_value_key";--> statement-breakpoint
ALTER INDEX "user_games_igdb_pendientes_idx" RENAME TO "user_games_igdb_pending_idx";--> statement-breakpoint
ALTER INDEX "polls_abiertas_idx" RENAME TO "polls_open_idx";--> statement-breakpoint
ALTER INDEX "overture_passes_user_activo_key" RENAME TO "overture_passes_user_active_key";--> statement-breakpoint
ALTER INDEX "overture_passes_fundadores_idx" RENAME TO "overture_passes_founders_idx";--> statement-breakpoint
ALTER INDEX "tickets_abiertos_por_persona_idx" RENAME TO "tickets_open_per_person_idx";--> statement-breakpoint
ALTER INDEX "tickets_abiertos_idx" RENAME TO "tickets_open_idx";--> statement-breakpoint

-- The staff audit log's append-only guard (migration 0009), with its message in English.
ALTER FUNCTION staff_audit_logs_inmutable() RENAME TO staff_audit_logs_immutable;--> statement-breakpoint
ALTER TRIGGER "staff_audit_logs_inmutable" ON "staff_audit_logs" RENAME TO "staff_audit_logs_immutable";--> statement-breakpoint
ALTER TRIGGER "staff_audit_logs_sin_truncate" ON "staff_audit_logs" RENAME TO "staff_audit_logs_no_truncate";--> statement-breakpoint
CREATE OR REPLACE FUNCTION staff_audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'staff_audit_logs is append-only: rows are never changed or deleted';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- Check constraints: only the one of a single-row table nobody reads on READY.
-- TODO(0.0.22): rename `user_settings_un_solo_tema` and `plan_grants_destino` (above).
ALTER TABLE "overture_counter" RENAME CONSTRAINT "overture_counter_una_fila" TO "overture_counter_single_row";

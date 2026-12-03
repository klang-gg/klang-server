-- Klang 0.0.23: the stats' `serie` goes (docs/17, what was left until 0.0.23). Its 0.0.20 name
-- for `series`: migration 0063 dropped its trigger and moved the primary key to `series`, and
-- left the column nullable because a 0.0.21 API, which names every column of its schema in its
-- inserts, could still be running while 0.0.22 deployed. 0.0.22 never names it, so dropping it
-- now breaks nobody, the 0.0.22 API that runs while 0.0.23 deploys included.
--
-- Written by hand: the Drizzle snapshot has lacked the column since 0063, so `db:generate`
-- doesn't propose it. Raw SQL on purpose: it's what a migration is.
--
-- Locks (docs/17, how long a migration locks): `DROP COLUMN` only touches the catalog (no table
-- rewrite: the space is reclaimed as rows are rewritten), but takes ACCESS EXCLUSIVE on each
-- table, behind the stats panels' queries. Neither table is read by READY or by the gateway, so
-- the usual 5 s bound: a longer wait fails the migration, the preDeploy stops and 0.0.22 keeps
-- running; deploying again retries it.

SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "stats_daily" DROP COLUMN IF EXISTS "serie";--> statement-breakpoint
ALTER TABLE "stats_hourly" DROP COLUMN IF EXISTS "serie";

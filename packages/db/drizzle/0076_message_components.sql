-- Klang 0.0.27 (U2): bot message components (docs/02, "Componentes de mensajes"; docs/12, section
-- 13 and 14.3, C.3). One column, `messages.components` (jsonb NULL, no default): the buttons,
-- selects and v2 layout a bot or an application's webhook sends, validated by @klang/shared
-- (`StoredComponent[]`), camelCase, with internal ids. NULL in every other message.
--
-- A 0.0.26 API and gateways keep running next to this one while the deploy switches, so it's
-- additive: a nullable column without a default, which 0.0.26 never names (Drizzle's `select()`
-- names its own columns, and its inserts leave it NULL). Nothing dropped or renamed, no backfill.
--
-- Locks. `messages` and its partitions are the hottest table: `ADD COLUMN` takes ACCESS EXCLUSIVE
-- on each of them. A nullable column without a default only touches the catalog, it doesn't
-- rewrite a row (like `application_id` in 0074), so the lock is held for milliseconds; the short
-- wait matters as much: while it waits for a reader, every new reader queues behind it. Drizzle
-- applies the pending migrations in one transaction, so `lock_timeout` makes a long wait fail the
-- migration (the preDeploy stops and 0.0.26 keeps running; deploying again retries it).

SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "components" jsonb;

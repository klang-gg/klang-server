-- Klang 0.0.28 (U8): the search finds a bot's v2 messages (docs/02, "La búsqueda de los mensajes
-- v2 (migración 0078)"; docs/12, 13). A v2 message has no `content`: what a person reads is in
-- its text displays (`messages.components`, migration 0076). The search's GIN is on
-- `to_tsvector(content)` (0016), so it never found them.
--
-- **Only the function is here.** `klang_components_text(components)` is the text of a component
-- tree: the `content` of every text display (type 10), wherever it is (top level, inside a
-- container, inside a section), in reading order, one per line. The same rule as
-- `textDisplayContents(...).join('\n')`, which is what `messagePlainText` of @klang/shared gives
-- for a message without text (apps/api/src/migration-0078.test.ts compares them). Button labels,
-- select placeholders, options and alt texts don't count: Discord's search doesn't index them
-- either, and they aren't what the message says.
--
-- - `IMMUTABLE`, `STRICT` and `PARALLEL SAFE`: it only reads its argument, so it can go in an
--   index (and NULL gives NULL without running it).
-- - A SQL-standard body (`RETURN`): parsed now, with its functions bound by OID, so the
--   restricted `search_path` Postgres 17 uses for maintenance (VACUUM, ANALYZE, REINDEX) changes
--   nothing; and it only uses `pg_catalog`.
-- - `strict $.**`: every value at every depth, in document order (an object's children, then
--   the next one). Strict, because lax mode unwraps arrays and would visit some nodes twice. The
--   filter skips anything without a numeric `type` 10 and a string `content`, without errors.
--   `walkComponents` only goes down `components`, `accessory` and `component`, but a stored tree
--   is validated (`StoredComponent[]`), and nothing else in it has a `type` 10.
--
-- **The index isn't here.** `messages_components_search_idx`, a GIN on `(guild_id,
-- to_tsvector('public.klang_search', klang_components_text(components))) WHERE components IS
-- NOT NULL AND deleted_at IS NULL`, is built right after, out of the migrations' transaction,
-- by `ensureMessageSearchIndexes` (src/search-indexes.ts), which migrate.ts calls after every
-- run: `CREATE INDEX CONCURRENTLY` on each partition (writes go on), the parent's index `ON ONLY`
-- and each partition's attached to it. Partitions created later get theirs from the parent,
-- like every index of `messages`. The snapshot of this migration has it, so `drizzle-kit
-- generate` sees no difference.
--
-- A 0.0.27 API and gateways keep running next to this one while the deploy switches: a new
-- function changes nothing for them. With the index built, their inserts and edits of a bot's
-- message keep it up to date (Postgres does it), and a person's message (components NULL) never
-- computes it: a partial index checks its predicate first.
--
-- Raw SQL on purpose: Drizzle doesn't create functions.

CREATE OR REPLACE FUNCTION public.klang_components_text(components jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
RETURN (
  SELECT coalesce(string_agg(t.content #>> '{}', E'\n' ORDER BY t.n), '')
  FROM jsonb_path_query(
    components,
    'strict $.**?(@.type == 10 && @.content.type() == "string").content'
  ) WITH ORDINALITY AS t(content, n)
);

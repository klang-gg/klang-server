/**
 * The two `channels` indexes of public threads (migration 0069, docs/02, threads), built out
 * of the migration's transaction.
 *
 * - `channels_threads_idx (parent_id, last_message_id DESC) WHERE type = 'thread'`: a
 *   channel's threads.
 * - `channels_guild_id_idx (guild_id) WHERE type <> 'thread'`: a server's channels, which
 *   until 0069 was the same index without the condition.
 *
 * Why here and not in 0069: their predicate uses the enum value `'thread'`, which Postgres
 * doesn't let the transaction that adds it use; and `CREATE INDEX CONCURRENTLY`, which builds
 * them without stopping writes on `channels` (every READY reads it), can't run inside a
 * transaction either. migrate.ts calls this after every migration run, so a new database (CI,
 * tests, development) and production end the same. It only does what's missing: once done, it's
 * two catalog reads.
 *
 * The new partial index is built under a temporary name **before** the old full one is
 * dropped, and renamed after: `channels` is never without an index by `guild_id`. A
 * `CONCURRENTLY` build that fails leaves an INVALID index behind; it's dropped and built again.
 *
 * Raw SQL justified: Drizzle neither builds indexes concurrently nor reads the
 * catalog.
 */
import type { Sql } from 'postgres';

/** The definitions, as Drizzle generates them in 0069's snapshot (schema/guilds.ts). */
const THREADS_INDEX = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "channels_threads_idx" ON "channels" USING btree ("parent_id","last_message_id" DESC NULLS LAST) WHERE "channels"."type" = 'thread'`;
const GUILD_INDEX_TEMPORARY = 'channels_guild_id_without_threads_idx';
const GUILD_INDEX = `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${GUILD_INDEX_TEMPORARY}" ON "channels" USING btree ("guild_id") WHERE "channels"."type" <> 'thread'`;

interface IndexState {
  readonly name: string;
  readonly valid: boolean;
  readonly partial: boolean;
}

async function indexesOf(sql: Sql): Promise<Map<string, IndexState>> {
  const rows = await sql<{ name: string; valid: boolean; partial: boolean }[]>`
    select c.relname as name, i.indisvalid as valid, i.indpred is not null as partial
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    where i.indrelid = 'public.channels'::regclass
      and c.relname in ('channels_threads_idx', 'channels_guild_id_idx', ${GUILD_INDEX_TEMPORARY})
  `;
  return new Map(rows.map((row) => [row.name, row]));
}

/** What was done, for the log: empty when everything was already in place. */
export async function ensureThreadIndexes(sql: Sql): Promise<string[]> {
  const done: string[] = [];
  let indexes = await indexesOf(sql);

  // A failed concurrent build leaves an INVALID index: out, and built again.
  for (const name of ['channels_threads_idx', GUILD_INDEX_TEMPORARY]) {
    if (indexes.get(name)?.valid === false) {
      await sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      done.push(`dropped invalid ${name}`);
    }
  }
  indexes = await indexesOf(sql);

  if (!indexes.has('channels_threads_idx')) {
    await sql.unsafe(THREADS_INDEX);
    done.push('built channels_threads_idx');
  }

  const guildIndex = indexes.get('channels_guild_id_idx');
  if (guildIndex?.partial !== true || !guildIndex.valid) {
    await sql.unsafe(GUILD_INDEX);
    if (guildIndex !== undefined) {
      await sql.unsafe('DROP INDEX CONCURRENTLY IF EXISTS "channels_guild_id_idx"');
    }
    // A rename takes a SHARE UPDATE EXCLUSIVE lock: reads and writes go on.
    await sql.unsafe(`ALTER INDEX "${GUILD_INDEX_TEMPORARY}" RENAME TO "channels_guild_id_idx"`);
    done.push('channels_guild_id_idx is now partial');
  }

  return done;
}

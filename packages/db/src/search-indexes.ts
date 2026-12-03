/**
 * The search index of a bot's v2 messages (migration 0078; docs/02, the v2 messages' search),
 * built out of the migration's transaction:
 *
 * `messages_components_search_idx`: GIN on `(guild_id, to_tsvector('public.klang_search',
 * klang_components_text(components))) WHERE components IS NOT NULL AND deleted_at IS NULL`.
 *
 * Why here and not in 0078: `messages` is the hottest table, and a plain `CREATE INDEX` holds a
 * SHARE lock on it (no message can be sent) for as long as the build takes. `CREATE INDEX
 * CONCURRENTLY` doesn't stop writes, but it can't run inside a transaction (Drizzle applies the
 * migrations in one), and Postgres doesn't build it on a partitioned table. So, as its
 * documentation says for partitioned tables:
 *
 * 1. The parent's index `ON ONLY messages`: only the catalog, and it starts INVALID. From now
 *    on, a partition created (`create_messages_partition`, partitions.ts) gets its own, already
 *    attached, like every index of `messages`.
 * 2. Each partition without one: `CREATE INDEX CONCURRENTLY` (reads and writes go on; it waits
 *    for the transactions already open), then `ALTER INDEX … ATTACH PARTITION` (a catalog change
 *    of milliseconds). With the last one attached, Postgres marks the parent's valid.
 *
 * Idempotent: migrate.ts calls this after every migration run, so a new database (CI, tests,
 * development) and production end the same, and a run that was cut halfway finishes the job.
 * Once done, it's one catalog read. A `CONCURRENTLY` build that fails leaves an INVALID index
 * behind: it's dropped and built again. Like the threads' indexes, a failure stops the deploy:
 * the function is already in place, the running version doesn't use the index, and deploying
 * again goes on from where it was.
 *
 * Raw SQL justified: Drizzle neither builds indexes concurrently nor attaches
 * them, nor reads the catalog.
 */
import type { Sql } from 'postgres';

export const COMPONENTS_SEARCH_INDEX = 'messages_components_search_idx';

/**
 * The definition after `ON <table>`, as Drizzle generates it in 0078's snapshot
 * (schema/messages.ts). Every partition's index must be the same as the parent's, or Postgres
 * refuses to attach it.
 */
const DEFINITION = `USING gin ("guild_id",to_tsvector('public.klang_search'::regconfig, public.klang_components_text("components"))) WHERE "components" IS NOT NULL AND "deleted_at" IS NULL`;

/**
 * How long the two short catalog steps wait for their lock. Creating the parent's index takes a
 * SHARE lock on `messages` alone (not its partitions); attaching one, SHARE UPDATE EXCLUSIVE on
 * the parent's index and ACCESS EXCLUSIVE on the new one (an insert into that partition waits
 * for it). Both are held for milliseconds (measured in docs/02), but a waiting lock queues the
 * sends behind it, so better to give up soon and try again.
 */
const LOCK_TIMEOUT = '1s';
const LOCK_ATTEMPTS = 10;

/**
 * A partition's own index, when this builds it: `messages_2026_11_components_search_idx` (39
 * characters, well under Postgres's 63). One created with its partition gets a name from Postgres.
 */
export function partitionIndexName(partition: string): string {
  return `${partition}_components_search_idx`;
}

interface PartitionState {
  readonly partition: string;
  /** Its index attached to the parent's, if any. */
  readonly attached: boolean;
  /** Its index with our name, if it isn't attached: valid or a failed build. */
  readonly own: { readonly valid: boolean } | null;
}

async function parentState(sql: Sql): Promise<{ valid: boolean } | null> {
  const [row] = await sql<{ valid: boolean }[]>`
    select i.indisvalid as valid
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    where i.indrelid = 'public.messages'::regclass and c.relname = ${COMPONENTS_SEARCH_INDEX}
  `;
  return row ?? null;
}

async function partitionStates(sql: Sql): Promise<PartitionState[]> {
  const rows = await sql<{ partition: string; attached: boolean; own_valid: boolean | null }[]>`
    select
      part.relname as partition,
      exists (
        select 1
        from pg_index pi
        join pg_inherits ii on ii.inhrelid = pi.indexrelid
        join pg_class parent_index on parent_index.oid = ii.inhparent
        where pi.indrelid = part.oid and parent_index.relname = ${COMPONENTS_SEARCH_INDEX}
      ) as attached,
      own.indisvalid as own_valid
    from pg_inherits inh
    join pg_class part on part.oid = inh.inhrelid
    left join lateral (
      select pi.indisvalid
      from pg_index pi
      join pg_class ic on ic.oid = pi.indexrelid
      where pi.indrelid = part.oid and ic.relname = part.relname || '_components_search_idx'
    ) own on true
    where inh.inhparent = 'public.messages'::regclass
    order by part.relname
  `;
  return rows.map((row) => ({
    partition: row.partition,
    attached: row.attached,
    own: row.own_valid === null ? null : { valid: row.own_valid },
  }));
}

function isLockTimeout(error: unknown): boolean {
  return (error as { code?: unknown }).code === '55P03';
}

/** A short catalog step in its own transaction, with `lock_timeout` and a few attempts. */
async function withLockTimeout(sql: Sql, statement: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
        await tx.unsafe(statement);
      });
      return;
    } catch (error) {
      if (!isLockTimeout(error) || attempt >= LOCK_ATTEMPTS) throw error;
    }
  }
}

/** What was done, for the log: empty when everything was already in place. */
export async function ensureMessageSearchIndexes(sql: Sql): Promise<string[]> {
  const parent = await parentState(sql);
  if (parent?.valid === true) return [];
  const done: string[] = [];

  if (parent === null) {
    await withLockTimeout(
      sql,
      `CREATE INDEX IF NOT EXISTS "${COMPONENTS_SEARCH_INDEX}" ON ONLY "messages" ${DEFINITION}`,
    );
    done.push(`created ${COMPONENTS_SEARCH_INDEX} on the parent`);
  }

  for (const state of await partitionStates(sql)) {
    if (state.attached) continue;
    const name = partitionIndexName(state.partition);
    if (state.own?.valid === false) {
      await sql.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      done.push(`dropped invalid ${name}`);
    }
    if (state.own?.valid !== true) {
      await sql.unsafe(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON "${state.partition}" ${DEFINITION}`,
      );
    }
    await withLockTimeout(
      sql,
      `ALTER INDEX "${COMPONENTS_SEARCH_INDEX}" ATTACH PARTITION "${name}"`,
    );
    done.push(`built ${name}`);
  }

  const after = await parentState(sql);
  if (after?.valid !== true) {
    throw new Error(
      `${COMPONENTS_SEARCH_INDEX} is still invalid: some partition of messages has no index attached.`,
    );
  }
  return done;
}

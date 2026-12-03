import { readFileSync } from 'node:fs';

import { createDatabase, ensureThreadIndexes } from '@klang/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0069 (docs/02, threads) over rows in their 0.0.23 shape, in a scratch database of
 * its own, as migration-0066.test.ts does: the migrations up to 0068 are applied, roles and a
 * channel are written as 0.0.23 wrote them, then 0069 in its own transaction, as the deploy
 * does, and then the indexes out of it (`ensureThreadIndexes`, as migrate.ts). The scratch
 * database is dropped at the end; the development one isn't touched.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0069_${Math.random().toString(36).slice(2, 8)}`;
const SCRATCH = (() => {
  const url = new URL(BASE_URL);
  url.pathname = `${url.pathname}${SUFFIX}`;
  return url.toString();
})();
const SCRATCH_NAME = new URL(SCRATCH).pathname.slice(1);
const FOLDER = new URL('../../../packages/db/drizzle/', import.meta.url);

interface JournalEntry {
  readonly idx: number;
  readonly tag: string;
}

function statementsOf(tag: string): string[] {
  return readFileSync(new URL(`${tag}.sql`, FOLDER), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement.replace(/--.*$/gm, '').trim() !== '');
}

const journal = (
  JSON.parse(readFileSync(new URL('meta/_journal.json', FOLDER), 'utf8')) as {
    entries: JournalEntry[];
  }
).entries;

const admin = createDatabase(BASE_URL, { max: 1 });
let scratch: ReturnType<typeof createDatabase>;

async function apply(entries: readonly JournalEntry[]): Promise<void> {
  await scratch.sql.begin(async (tx) => {
    for (const entry of entries) {
      for (const statement of statementsOf(entry.tag)) await tx.unsafe(statement);
    }
  });
}

const OWNER = 900000000000000001n;
const GUILD = 900000000000000010n;
const CLOSED_GUILD = 900000000000000011n;
const CHANNEL = 900000000000000020n;
const ROLE = {
  everyone: 900000000000000100n,
  // An @everyone that can't write: it stays as it is.
  closedEveryone: 900000000000000101n,
  mods: 900000000000000102n,
  plain: 900000000000000103n,
};
const SEND = 1n << 1n;
const MANAGE_MESSAGES = 1n << 2n;
const THREAD_BITS = (1n << 15n) | (1n << 16n);
const MANAGE_THREADS = 1n << 32n;

describe('migration 0069 over rows of 0.0.23', () => {
  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    const last = journal.findIndex((entry) => entry.tag.startsWith('0069_'));
    expect(last).toBeGreaterThan(0);
    await apply(journal.slice(0, last));

    const sql = scratch.sql;
    await sql`insert into users (id, username, display_name, email)
      values (${OWNER.toString()}, 'm0069owner', 'owner', 'm0069@example.com')`;
    for (const id of [GUILD, CLOSED_GUILD]) {
      await sql`insert into guilds (id, type, name, owner_id)
        values (${id.toString()}, 'server', 'Old server', ${OWNER.toString()})`;
    }
    const role = (id: bigint, guild: bigint, permissions: bigint, everyone: boolean) =>
      sql`insert into roles (id, guild_id, name, permissions, position, is_everyone)
        values (${id.toString()}, ${guild.toString()}, ${everyone ? '@everyone' : 'role'},
          ${permissions.toString()}, ${everyone ? 0 : 1}, ${everyone})`;
    await role(ROLE.everyone, GUILD, 1n | SEND, true);
    await role(ROLE.closedEveryone, CLOSED_GUILD, 1n, true);
    await role(ROLE.mods, GUILD, 1n | MANAGE_MESSAGES, false);
    await role(ROLE.plain, GUILD, 1n | SEND, false);
    await sql`insert into channels (id, guild_id, type, name)
      values (${CHANNEL.toString()}, ${GUILD.toString()}, 'text', 'general')`;

    // And 0069, on its own, as the 0.0.24 deploy applies it; then the indexes, out of it.
    await apply(journal.slice(last, last + 1));
    await ensureThreadIndexes(sql);
  }, 180_000);

  afterAll(async () => {
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  it('gives the thread bits to @everyone that writes, and MANAGE_THREADS to who manages messages', async () => {
    const rows = await scratch.sql<{ id: string; permissions: string }[]>`
      select id, permissions from roles order by id`;
    const of = new Map(rows.map((row) => [BigInt(row.id), BigInt(row.permissions)]));
    expect(of.get(ROLE.everyone)).toBe(1n | SEND | THREAD_BITS);
    // Whoever couldn't write stays closed: nobody gets what they didn't have.
    expect(of.get(ROLE.closedEveryone)).toBe(1n);
    expect(of.get(ROLE.mods)).toBe(1n | MANAGE_MESSAGES | MANAGE_THREADS);
    // Only @everyone gets the thread bits; other roles inherit them from it.
    expect(of.get(ROLE.plain)).toBe(1n | SEND);
  });

  it('leaves the channels as they were: not threads, unlocked, without a count', async () => {
    const [channel] = await scratch.sql<
      { owner_id: string | null; locked: boolean; message_count: number | null }[]
    >`select owner_id, locked, message_count from channels where id = ${CHANNEL.toString()}`;
    expect(channel).toEqual({ owner_id: null, locked: false, message_count: null });
  });

  it('counts a thread’s messages in their own INSERT, and only a thread’s', async () => {
    const sql = scratch.sql;
    // In the current month's partition: ids from now (the thread's activity starts before them).
    const now = BigInt(Date.now() - 1735689600000) << 22n;
    const thread = now;
    await sql`insert into channels (id, guild_id, type, name, parent_id, message_count, last_message_id)
      values (${thread.toString()}, ${GUILD.toString()}, 'thread', 'A thread',
        ${CHANNEL.toString()}, 0, ${thread.toString()})`;
    for (const [i, channel] of [
      [1n, thread],
      [2n, thread],
      [3n, CHANNEL],
    ] as const) {
      await sql`insert into messages (id, channel_id, guild_id, author_id, content)
        values (${(now + i).toString()}, ${channel.toString()}, ${GUILD.toString()},
          ${OWNER.toString()}, 'hi')`;
    }
    const rows = await sql<{ id: string; message_count: number | null; last_message_id: string }[]>`
      select id::text, message_count, last_message_id::text from channels
      where id in (${thread.toString()}, ${CHANNEL.toString()}) order by id desc`;
    expect(rows).toEqual([
      { id: CHANNEL.toString(), message_count: null, last_message_id: (now + 3n).toString() },
      { id: thread.toString(), message_count: 2, last_message_id: (now + 2n).toString() },
    ]);
  });

  it('builds the partial indexes, and a server’s channels go through channels_guild_id_idx', async () => {
    const sql = scratch.sql;
    const indexes = await sql<{ name: string; definition: string }[]>`
      select indexrelid::regclass::text as name, pg_get_indexdef(indexrelid) as definition
      from pg_index where indrelid = 'channels'::regclass order by 1`;
    const byName = new Map(indexes.map((row) => [row.name, row.definition]));
    expect(byName.get('channels_guild_id_idx')).toContain(`WHERE (type <> 'thread'::channel_type)`);
    expect(byName.get('channels_threads_idx')).toContain(
      `(parent_id, last_message_id DESC NULLS LAST) WHERE (type = 'thread'::channel_type)`,
    );
    // Idempotent: a second run has nothing to do.
    expect(await ensureThreadIndexes(sql)).toEqual([]);

    // The READY's query (`loadServers`), with the planner told not to scan the (tiny) table.
    const plan = await sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return tx<{ 'QUERY PLAN': string }[]>`
        explain select * from channels
        where guild_id in (${GUILD.toString()}) and type <> 'thread' limit 500`;
    });
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain('channels_guild_id_idx');
  });
});

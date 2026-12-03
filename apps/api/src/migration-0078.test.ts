import { readFileSync } from 'node:fs';

import {
  COMPONENTS_SEARCH_INDEX,
  createDatabase,
  ensureMessageSearchIndexes,
  partitionIndexName,
} from '@klang/db';
import {
  ComponentType,
  MessageFlag,
  messageComponentsSchema,
  messagePlainText,
  textDisplayContents,
  type MessageComponent,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0078 (docs/02, the v2 messages' search) in a scratch database of its own, as
 * migration-0069.test.ts does: the migrations up to 0077 in one transaction, a person's and a
 * bot's messages in two partitions, then 0078 in its own transaction, as the deploy does, and the
 * index out of it (`ensureMessageSearchIndexes`, as migrate.ts). And the function against the
 * rule of @klang/shared, on fixtures and on generated trees. The scratch database is dropped at
 * the end; the development one isn't touched.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0078_${Math.random().toString(36).slice(2, 8)}`;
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
const M0078 = journal.findIndex((entry) => entry.tag.startsWith('0078_'));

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
const CHANNEL = 900000000000000020n;
/** The snowflake of an instant: inside that month's partition. */
const idAt = (iso: string, n: bigint): bigint =>
  (BigInt(Date.parse(iso) - 1735689600000) << 22n) + n;
const NOW = new Date().toISOString();

const V2: MessageComponent[] = [
  {
    type: ComponentType.CONTAINER,
    components: [
      { type: ComponentType.TEXT_DISPLAY, content: '## Informe del día' },
      {
        type: ComponentType.SECTION,
        components: [
          { type: ComponentType.TEXT_DISPLAY, content: 'Todo en verde, sin incidencias' },
        ],
        accessory: { type: ComponentType.BUTTON, style: 1, label: 'Detalles', customId: 'details' },
      },
    ],
  },
];

/** The partitions of `messages` and whether each has its index attached to the parent's. */
async function partitions(): Promise<{ partition: string; index: string | null }[]> {
  return scratch.sql<{ partition: string; index: string | null }[]>`
    select part.relname as partition, (
      select ic.relname from pg_index pi
      join pg_class ic on ic.oid = pi.indexrelid
      join pg_inherits ii on ii.inhrelid = pi.indexrelid
      join pg_class parent_index on parent_index.oid = ii.inhparent
      where pi.indrelid = part.oid and parent_index.relname = ${COMPONENTS_SEARCH_INDEX}
    ) as index
    from pg_inherits inh join pg_class part on part.oid = inh.inhrelid
    where inh.inhparent = 'messages'::regclass order by 1`;
}

async function parentValid(): Promise<boolean | null> {
  const [row] = await scratch.sql<{ valid: boolean }[]>`
    select indisvalid as valid from pg_index where indexrelid = ${COMPONENTS_SEARCH_INDEX}::regclass`;
  return row?.valid ?? null;
}

describe('migration 0078: the v2 messages’ search index', () => {
  let firstRun: string[];

  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    expect(M0078).toBeGreaterThan(0);
    await apply(journal.slice(0, M0078));

    const sql = scratch.sql;
    // Last month too, so there are two partitions with rows.
    await sql`select create_messages_partition(
      (date_trunc('month', now() at time zone 'UTC') - interval '1 month')::date)`;
    await sql`insert into users (id, username, display_name, email)
      values (${OWNER.toString()}, 'm0078owner', 'owner', 'm0078@example.com')`;
    await sql`insert into guilds (id, type, name, owner_id)
      values (${GUILD.toString()}, 'server', 'Server', ${OWNER.toString()})`;
    await sql`insert into channels (id, guild_id, type, name)
      values (${CHANNEL.toString()}, ${GUILD.toString()}, 'text', 'general')`;
    const lastMonth = new Date();
    lastMonth.setUTCDate(1);
    lastMonth.setUTCMonth(lastMonth.getUTCMonth() - 1);
    for (const [at, n] of [
      [lastMonth.toISOString(), 1n],
      [NOW, 2n],
    ] as const) {
      // A person's message and a bot's v2 one, as 0.0.27 writes them.
      await sql`insert into messages (id, channel_id, guild_id, author_id, content)
        values (${idAt(at, n * 10n).toString()}, ${CHANNEL.toString()}, ${GUILD.toString()},
          ${OWNER.toString()}, 'un informe escrito a mano')`;
      await sql`insert into messages (id, channel_id, guild_id, author_id, content, flags, components)
        values (${idAt(at, n * 10n + 1n).toString()}, ${CHANNEL.toString()}, ${GUILD.toString()},
          ${OWNER.toString()}, '', ${MessageFlag.IS_COMPONENTS_V2}, ${JSON.stringify(V2)}::jsonb)`;
    }

    // 0078 on its own, as the 0.0.28 deploy applies it; then the index, out of it.
    await apply(journal.slice(M0078, M0078 + 1));
    firstRun = await ensureMessageSearchIndexes(sql);
  }, 180_000);

  afterAll(async () => {
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  it('keeps the index out of the migration: 0078 only creates the function', () => {
    const statements = statementsOf(journal[M0078]?.tag ?? '');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/CREATE OR REPLACE FUNCTION public\.klang_components_text/);
    // Without its comments, which explain where the index is built.
    expect(statements.join('\n').replace(/--.*$/gm, '')).not.toMatch(/CREATE INDEX/i);
  });

  it('builds it concurrently on every partition, attached to a valid parent', async () => {
    const all = await partitions();
    expect(all.length).toBeGreaterThanOrEqual(3);
    for (const { partition, index } of all) expect(index).toBe(partitionIndexName(partition));
    expect(firstRun[0]).toBe(`created ${COMPONENTS_SEARCH_INDEX} on the parent`);
    expect(firstRun.slice(1)).toEqual(
      all.map(({ partition }) => `built ${partitionIndexName(partition)}`),
    );
    expect(await parentValid()).toBe(true);

    const [definition] = await scratch.sql<{ definition: string }[]>`
      select pg_get_indexdef(${COMPONENTS_SEARCH_INDEX}::regclass) as definition`;
    expect(definition?.definition).toContain(
      "USING gin (guild_id, to_tsvector('klang_search'::regconfig, klang_components_text(components))) WHERE ((components IS NOT NULL) AND (deleted_at IS NULL))",
    );
  });

  it('is idempotent: a second run has nothing to do', async () => {
    expect(await ensureMessageSearchIndexes(scratch.sql)).toEqual([]);
  });

  it('gives a partition created later its own, from the parent', async () => {
    const [row] = await scratch.sql<{ name: string }[]>`
      select create_messages_partition(
        (date_trunc('month', now() at time zone 'UTC') + interval '6 months')::date) as name`;
    const created = (await partitions()).find(({ partition }) => partition === row?.name);
    expect(created?.index).not.toBeNull();
    expect(await parentValid()).toBe(true);
  });

  it('drops a failed concurrent build and builds it again', async () => {
    const sql = scratch.sql;
    await sql.unsafe(`DROP INDEX "${COMPONENTS_SEARCH_INDEX}"`);
    const [first] = await partitions();
    const name = partitionIndexName(first?.partition ?? '');
    // A UNIQUE build over repeated rows fails and leaves an INVALID index with our name, as a
    // build cut halfway does.
    await sql
      .unsafe(
        `CREATE UNIQUE INDEX CONCURRENTLY "${name}" ON "${first?.partition ?? ''}" (guild_id)`,
      )
      .catch(() => undefined);
    const [left] = await sql<{ valid: boolean }[]>`
      select indisvalid as valid from pg_index where indexrelid = ${name}::regclass`;
    expect(left?.valid).toBe(false);

    const done = await ensureMessageSearchIndexes(sql);
    expect(done).toContain(`dropped invalid ${name}`);
    expect(done).toContain(`built ${name}`);
    expect(await parentValid()).toBe(true);
    for (const { index } of await partitions()) expect(index).not.toBeNull();
  });

  it('a search by words goes through both indexes, the text’s and the v2 messages’', async () => {
    // A server with some history (5000 people's messages): with a handful, Postgres rightly
    // reads the whole server from the GIN's `guild_id` and filters.
    await scratch.sql`
      insert into messages (id, channel_id, guild_id, author_id, content)
      select ${idAt(NOW, 1000n).toString()}::bigint + g, ${CHANNEL.toString()}, ${GUILD.toString()},
        ${OWNER.toString()}, 'mensaje número ' || g
      from generate_series(1, 5000) g`;
    await scratch.sql`analyze messages`;
    const plan = await scratch.sql.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      await tx`set local enable_indexscan = off`;
      return tx<{ 'QUERY PLAN': string }[]>`
        explain select id from messages
        where deleted_at is null
          and ((guild_id = ${GUILD.toString()}
                and to_tsvector('public.klang_search'::regconfig, content)
                  @@ to_tsquery('public.klang_search'::regconfig, 'informe:*'))
            or (guild_id = ${GUILD.toString()} and components is not null
                and to_tsvector('public.klang_search'::regconfig, public.klang_components_text(components))
                  @@ to_tsquery('public.klang_search'::regconfig, 'informe:*')))
        order by id desc limit 26`;
    });
    const text = plan.map((row) => row['QUERY PLAN']).join('\n');
    expect(text).toContain('BitmapOr');
    expect(text).toContain('_components_search_idx');
    expect(text).toContain('_guild_id_to_tsvector_idx');

    const found = await scratch.sql<{ count: string }[]>`
      select count(*)::text as count from messages
      where guild_id = ${GUILD.toString()} and components is not null and deleted_at is null
        and to_tsvector('public.klang_search'::regconfig, public.klang_components_text(components))
          @@ to_tsquery('public.klang_search'::regconfig, 'incidencia:*')`;
    expect(found[0]?.count).toBe('2');
  });

  describe('klang_components_text, the same rule as messagePlainText', () => {
    const sqlText = async (components: readonly MessageComponent[]): Promise<string | null> => {
      const [row] = await scratch.sql<{ text: string | null }[]>`
        select public.klang_components_text(${JSON.stringify(components)}::jsonb) as text`;
      return row?.text ?? null;
    };
    const tsText = (components: readonly MessageComponent[]): string =>
      messagePlainText('', components);

    const FIXTURES: Record<string, MessageComponent[]> = {
      empty: [],
      'top-level text displays': [
        { type: ComponentType.TEXT_DISPLAY, content: 'Hola' },
        { type: ComponentType.TEXT_DISPLAY, content: '<@1> ¿qué tal?' },
      ],
      'a container with a section, a gallery and a separator': [
        {
          type: ComponentType.CONTAINER,
          accentColor: 0xff0000,
          components: [
            { type: ComponentType.TEXT_DISPLAY, content: 'Primero' },
            {
              type: ComponentType.SECTION,
              components: [
                { type: ComponentType.TEXT_DISPLAY, content: 'Dentro\nde una sección' },
                { type: ComponentType.TEXT_DISPLAY, content: 'y otra' },
              ],
              accessory: {
                type: ComponentType.THUMBNAIL,
                media: { url: 'https://example.com/a.png' },
                description: 'el texto alternativo no cuenta',
              },
            },
            {
              type: ComponentType.MEDIA_GALLERY,
              items: [{ media: { url: 'https://example.com/b.png' }, description: 'tampoco' }],
            },
            { type: ComponentType.SEPARATOR, divider: true },
            { type: ComponentType.TEXT_DISPLAY, content: 'Último "con comillas" y \\ barra' },
          ],
        },
        { type: ComponentType.TEXT_DISPLAY, content: 'fuera 🎉' },
      ],
      'only buttons and a select (v1): no text': [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            { type: ComponentType.BUTTON, style: 1, label: 'Sí', customId: 'yes' },
            { type: ComponentType.BUTTON, style: 5, label: 'Web', url: 'https://example.com' },
          ],
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            {
              type: ComponentType.STRING_SELECT,
              customId: 'pick',
              placeholder: 'Elige',
              options: [{ label: 'Uno', value: '1', description: 'el primero' }],
            },
          ],
        },
      ],
      'a section with a button beside, at the top level': [
        {
          type: ComponentType.SECTION,
          components: [{ type: ComponentType.TEXT_DISPLAY, content: 'texto' }],
          accessory: { type: ComponentType.BUTTON, style: 2, label: 'Botón', customId: 'b' },
        },
      ],
    };

    it.each(Object.entries(FIXTURES))('%s', async (_name, components) => {
      expect(messageComponentsSchema.safeParse(components).success).toBe(true);
      expect(await sqlText(components)).toBe(tsText(components));
      expect(tsText(components)).toBe(textDisplayContents(components).join('\n'));
    });

    it('and on 300 generated trees', async () => {
      // A small deterministic generator (mulberry32): the same trees every run.
      let seed = 0x0078;
      const random = (): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = seed;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
      const WORDS = [
        'hola',
        'Ñandú',
        'café',
        '<@1>',
        '**negrita**',
        '"x"',
        '\\',
        '\n',
        '🎉',
        'a b',
      ];
      const text = (): string =>
        Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(WORDS)).join(' ');
      const display = () => ({ type: ComponentType.TEXT_DISPLAY, content: text() }) as const;
      const button = (n: number) =>
        ({
          type: ComponentType.BUTTON,
          style: 1,
          label: text(),
          customId: `b${String(n)}`,
        }) as const;
      let counter = 0;
      const section = () =>
        ({
          type: ComponentType.SECTION,
          components: Array.from({ length: 1 + Math.floor(random() * 3) }, display),
          accessory:
            random() < 0.5
              ? button(counter++)
              : {
                  type: ComponentType.THUMBNAIL,
                  media: { url: 'https://example.com/t.png' },
                  description: text(),
                },
        }) as const;
      const inner = () =>
        pick([
          display,
          section,
          () => ({ type: ComponentType.SEPARATOR }) as const,
          () => ({ type: ComponentType.ACTION_ROW, components: [button(counter++)] }) as const,
          () =>
            ({
              type: ComponentType.MEDIA_GALLERY,
              items: [{ media: { url: 'https://example.com/g.png' }, description: text() }],
            }) as const,
        ])();
      const top = () =>
        random() < 0.4
          ? ({
              type: ComponentType.CONTAINER,
              components: Array.from({ length: 1 + Math.floor(random() * 5) }, inner),
            } as const)
          : inner();

      for (let round = 0; round < 300; round++) {
        counter = 0;
        const components = Array.from(
          { length: Math.floor(random() * 5) },
          top,
        ) as unknown as MessageComponent[];
        expect(messageComponentsSchema.safeParse(components).success).toBe(true);
        expect(await sqlText(components)).toBe(tsText(components));
      }
    }, 60_000);
  });
});

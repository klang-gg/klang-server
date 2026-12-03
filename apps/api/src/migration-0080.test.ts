import { readFileSync } from 'node:fs';

import { createDatabase, eq, getMySubscription, schema } from '@klang/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0080 (Klang 0.0.30, docs/02, "Del proveedor de pago a Stripe"): the read-only
 * `polar_*` copies that 0079 left go. In a scratch database of its own, as
 * migration-0079.test.ts does: the migrations up to 0079 are applied, rows are written as 0.0.29
 * writes them (a few thousand, to measure it), then 0080 in its own transaction, as the deploy
 * does, while a 0.0.29 reader with named prepared statements (the API's and the gateway's
 * `DATABASE_PREPARE`) keeps asking what every READY asks. The scratch database is dropped at the
 * end; the development one isn't touched.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0080_${Math.random().toString(36).slice(2, 8)}`;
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

/** 0080's place in the journal, and its file. */
const INDEX = journal.findIndex((entry) => entry.tag.startsWith('0080_'));
const TAG = journal[INDEX]?.tag ?? '';

const admin = createDatabase(BASE_URL, { max: 1 });
let scratch: ReturnType<typeof createDatabase>;
/** A 0.0.29 process: named prepared statements, as the API and the gateway run in production. */
let running: ReturnType<typeof createDatabase> | undefined;
function proc(): ReturnType<typeof createDatabase> {
  if (running === undefined) throw new Error('the 0.0.29 process is not open');
  return running;
}

/** How many rows of each: production has 2 subscriptions, 0 server ones and 1 pass (docs/07). */
const USERS = 5000;
const GUILDS = 5000;
const PASSES = 500;
const OWNER = 910000000000000001n;
const GUILD = 910000000000100000n;

const COPIES = [
  ['guild_subscriptions', 'polar_subscription_id'],
  ['overture_passes', 'polar_customer_id'],
  ['overture_passes', 'polar_order_id'],
  ['subscriptions', 'polar_customer_id'],
  ['subscriptions', 'polar_subscription_id'],
] as const;

/** How long each statement of 0080 took, and since when each table was locked, in ms. */
const timings: { statement: string; ms: number; startedAt: number }[] = [];
let migrationStart = 0;
let committedAt = 0;
/** The slowest READY read that ran while 0080 was being applied. */
let slowestRead = 0;
let readsDuring = 0;

async function copiesLeft(): Promise<string[]> {
  const rows = await scratch.sql<{ name: string }[]>`
    select table_name || '.' || column_name as name from information_schema.columns
    where table_schema = 'public' and column_name like 'polar\\_%'
    order by name`;
  return rows.map((row) => row.name);
}

describe('migration 0080 over rows of 0.0.29', () => {
  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    expect(INDEX).toBeGreaterThan(0);
    await scratch.sql.begin(async (tx) => {
      for (const entry of journal.slice(0, INDEX)) {
        for (const statement of statementsOf(entry.tag)) await tx.unsafe(statement);
      }
    });

    const sql = scratch.sql;
    // People with a Stripe subscription each, servers with a Stripe tier and the passes, as
    // 0.0.29 writes them (it never names the copies: 0079 fills them).
    await sql.unsafe(`
      insert into users (id, username, display_name, email)
      select ${OWNER.toString()} + n, 'm0080u' || n, 'u' || n, 'm0080u' || n || '@example.com'
      from generate_series(0, ${String(USERS - 1)}) n`);
    await sql.unsafe(`
      insert into subscriptions (id, user_id, provider, provider_subscription_id,
        provider_customer_id, plan, status, current_period_end, amount, currency)
      select 810000000000000000 + n, ${OWNER.toString()} + n, 'stripe', 'sub_m0080_' || n,
        'cus_m0080_' || n, (case when n % 2 = 0 then 'pro' else 'plus' end)::subscription_plan, 'active',
        now() + interval '20 days', 999, 'eur'
      from generate_series(0, ${String(USERS - 1)}) n`);
    await sql.unsafe(`
      insert into guilds (id, type, name, owner_id)
      select ${GUILD.toString()} + n, 'server', 'Server ' || n, ${OWNER.toString()} + n
      from generate_series(0, ${String(GUILDS - 1)}) n`);
    await sql.unsafe(`
      insert into guild_subscriptions (id, guild_id, subscriber_user_id, provider,
        provider_subscription_id, provider_customer_id, tier, status, amount, currency)
      select 820000000000000000 + n, ${GUILD.toString()} + n, ${OWNER.toString()} + n, 'stripe',
        'sub_m0080_guild_' || n, 'cus_m0080_' || n, 1 + n % 2, 'active', 499, 'eur'
      from generate_series(0, ${String(GUILDS - 1)}) n`);
    await sql.unsafe(`
      insert into overture_passes (number, user_id, provider, provider_payment_id,
        provider_customer_id, amount, currency)
      select n, ${OWNER.toString()} + 1000 + n, 'stripe', 'pi_m0080_' || n, 'cus_m0080_' || n, 24900,
        'eur'
      from generate_series(1, ${String(PASSES)}) n`);
    await sql.unsafe('analyze');
    expect(await copiesLeft()).toEqual(COPIES.map(([table, column]) => `${table}.${column}`));

    // A 0.0.29 process that already prepared READY's reads before the deploy.
    running = createDatabase(SCRATCH, { max: 1, prepare: true });
    await getMySubscription(proc().db, OWNER);

    // And 0080, on its own, as the 0.0.30 deploy applies it, with READY's read going on.
    const state = { migrating: true };
    const reader = (async () => {
      while (state.migrating) {
        const before = performance.now();
        await getMySubscription(proc().db, OWNER + 2n);
        const ms = performance.now() - before;
        if (committedAt === 0) {
          readsDuring += 1;
          slowestRead = Math.max(slowestRead, ms);
        }
      }
    })();
    migrationStart = performance.now();
    await scratch.sql.begin(async (tx) => {
      for (const statement of statementsOf(TAG)) {
        const before = performance.now();
        await tx.unsafe(statement);
        const text = statement.replace(/--.*$/gm, '').trim().replace(/\s+/g, ' ');
        timings.push({
          statement: text.slice(0, 90),
          ms: performance.now() - before,
          startedAt: before,
        });
      }
    });
    committedAt = performance.now();
    state.migrating = false;
    await reader;
    await sql.unsafe('analyze');
  }, 240_000);

  afterAll(async () => {
    const total = committedAt - migrationStart;
    console.log(
      [
        `\n  migration 0080 over ${String(USERS)} subscriptions, ${String(GUILDS)} server ones and ${String(PASSES)} passes: ${total.toFixed(1)} ms`,
        ...timings
          .filter((t) => t.statement.startsWith('ALTER'))
          .map(
            (t) =>
              `    ${t.ms.toFixed(1).padStart(6)} ms, locked ${(committedAt - t.startedAt).toFixed(1).padStart(6)} ms until the commit  ${t.statement}`,
          ),
        `  READY's read during it: ${String(readsDuring)} reads, the slowest ${slowestRead.toFixed(1)} ms`,
      ].join('\n'),
    );
    await running?.sql.end();
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  it('drops the five copies and nothing else', async () => {
    expect(await copiesLeft()).toEqual([]);
    const [sub] = await scratch.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.providerSubscriptionId, 'sub_m0080_0'))
      .limit(1);
    expect(sub).toMatchObject({
      provider: 'stripe',
      providerCustomerId: 'cus_m0080_0',
      plan: 'pro',
      currency: 'eur',
    });
    const [guildSub] = await scratch.db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.guildId, GUILD))
      .limit(1);
    expect(guildSub).toMatchObject({
      providerSubscriptionId: 'sub_m0080_guild_0',
      providerCustomerId: 'cus_m0080_0',
      tier: 1,
    });
    const [pass] = await scratch.db
      .select()
      .from(schema.overturePasses)
      .where(eq(schema.overturePasses.number, 1))
      .limit(1);
    expect(pass).toMatchObject({ providerPaymentId: 'pi_m0080_1', status: 'active' });
    const constraints = await scratch.sql<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid::regclass::text in ('subscriptions', 'guild_subscriptions', 'overture_passes')
        and contype = 'u'
      order by conname`;
    expect(constraints.map((c) => c.conname)).toEqual([
      'guild_subscriptions_providerSubscriptionId_unique',
      'overture_passes_providerPaymentId_unique',
      'subscriptions_providerSubscriptionId_unique',
    ]);
  });

  it('a 0.0.29 process keeps reading and writing, its prepared statements included', async () => {
    // READY's read, on the connection that prepared it before the migration.
    const mine = await getMySubscription(proc().db, OWNER);
    expect(mine).toMatchObject({ plan: 'pro', status: 'active' });
    expect(await getMySubscription(proc().db, OWNER + 1n)).toMatchObject({ plan: 'plus' });
    // The pass (the people with one are 1001 to 1500).
    expect((await getMySubscription(proc().db, OWNER + 1001n))?.overture).toBe(1);
    // The webhooks' writes, which 0.0.29 does as Drizzle writes them (every column it knows).
    await proc()
      .db.insert(schema.subscriptions)
      .values({
        id: 830000000000000001n,
        userId: OWNER + 3n,
        provider: 'stripe',
        providerSubscriptionId: 'sub_m0080_new',
        providerCustomerId: 'cus_m0080_3',
        plan: 'pro',
        status: 'active',
        currency: 'usd',
      });
    await proc()
      .db.update(schema.guildSubscriptions)
      .set({ cancelAtPeriodEnd: true })
      .where(eq(schema.guildSubscriptions.providerSubscriptionId, 'sub_m0080_guild_1'));
    const [updated] = await proc()
      .db.select({ cancel: schema.guildSubscriptions.cancelAtPeriodEnd })
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.providerSubscriptionId, 'sub_m0080_guild_1'))
      .limit(1);
    expect(updated?.cancel).toBe(true);
  });

  it('applies again over a database without the copies', async () => {
    await scratch.sql.begin(async (tx) => {
      for (const statement of statementsOf(TAG)) await tx.unsafe(statement);
    });
    expect(await copiesLeft()).toEqual([]);
  });

  it('only touches the catalog: milliseconds, and READY waits at most that long', () => {
    expect(timings).toHaveLength(4);
    expect(committedAt - migrationStart).toBeLessThan(1000);
    expect(slowestRead).toBeLessThan(1000);
  });
});

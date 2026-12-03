import { readFileSync } from 'node:fs';

import { createDatabase, desc, eq, schema, sql as drizzleSql } from '@klang/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0079 (Klang 0.0.29, docs/02, "Del proveedor de pago a Stripe") over rows in their
 * 0.0.28 shape, in a scratch database of its own, as migration-0069.test.ts does: the migrations
 * up to 0078 are applied, Polar's rows are written as 0.0.28 wrote them (a few thousand, to
 * measure it), then 0079 in its own transaction, as the deploy does. The scratch database is
 * dropped at the end; the development one isn't touched.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0079_${Math.random().toString(36).slice(2, 8)}`;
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

/** How long each statement of 0079 took, in ms. */
const timings: { statement: string; ms: number }[] = [];
let totalMs = 0;

async function apply(entries: readonly JournalEntry[], measure = false): Promise<void> {
  const started = performance.now();
  await scratch.sql.begin(async (tx) => {
    for (const entry of entries) {
      for (const statement of statementsOf(entry.tag)) {
        const before = performance.now();
        await tx.unsafe(statement);
        if (measure) {
          const text = statement.replace(/--.*$/gm, '').trim().replace(/\s+/g, ' ');
          timings.push({ statement: text.slice(0, 90), ms: performance.now() - before });
        }
      }
    }
  });
  if (measure) totalMs = performance.now() - started;
}

/** How many rows of each, a few thousand: production has 1, 0, 0 and 182 (docs/07). */
const USERS = 2000;
const WEBHOOKS = 10_000;
const OWNER = 900000000000000001n;
const GUILD = 900000000000000010n;
const SUB = 'pol_sub_0001';
const GUILD_SUB = 'pol_sub_guild_0001';
const ORDER = 'pol_order_0001';

describe('migration 0079 over rows of 0.0.28', () => {
  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    const last = journal.findIndex((entry) => entry.tag.startsWith('0079_'));
    expect(last).toBeGreaterThan(0);
    await apply(journal.slice(0, last));

    const sql = scratch.sql;
    // People, one Polar subscription each, as 0.0.28 wrote them (currency always written).
    await sql.unsafe(`
      insert into users (id, username, display_name, email)
      select ${OWNER.toString()} + n, 'm0079u' || n, 'u' || n, 'm0079u' || n || '@example.com'
      from generate_series(0, ${String(USERS - 1)}) n`);
    await sql.unsafe(`
      insert into subscriptions (id, user_id, polar_subscription_id, polar_customer_id, plan,
        status, current_period_end, amount, currency)
      select 800000000000000000 + n, ${OWNER.toString()} + n,
        case when n = 0 then '${SUB}' else 'pol_sub_x' || n end, 'pol_cus_' || n, 'plus',
        'canceled', now() + interval '10 days', 499, 'usd'
      from generate_series(0, ${String(USERS - 1)}) n`);
    await sql`insert into guilds (id, type, name, owner_id)
      values (${GUILD.toString()}, 'server', 'Paid server', ${OWNER.toString()})`;
    await sql`insert into guild_subscriptions (id, guild_id, subscriber_user_id,
        polar_subscription_id, tier, status, amount, currency)
      values (800000000000900000, ${GUILD.toString()}, ${OWNER.toString()}, ${GUILD_SUB}, 1,
        'active', 499, 'usd')`;
    await sql`insert into overture_passes (number, user_id, polar_order_id, polar_customer_id,
        amount, currency)
      values (1, ${OWNER.toString()}, ${ORDER}, 'pol_cus_0', 24900, 'usd')`;
    // Polar's webhooks: `subscription.*` carry the subscription in `data.id`, `order.*` in
    // `data.subscription_id`.
    await sql.unsafe(`
      insert into processed_webhooks (event_id, type, payload, received_at, processed_at)
      select 'msg_' || n, 'subscription.updated',
        jsonb_build_object('type', 'subscription.updated',
          'data', jsonb_build_object('id', 'pol_sub_x' || (n % ${String(USERS)}))),
        now() - (n || ' seconds')::interval, now()
      from generate_series(1, ${String(WEBHOOKS)}) n`);
    await sql`insert into processed_webhooks (event_id, type, payload, received_at)
      values
        ('msg_polar_sub', 'subscription.canceled',
          ${JSON.stringify({ type: 'subscription.canceled', data: { id: SUB } })}::jsonb, now() - interval '2 days'),
        ('msg_polar_order', 'order.paid',
          ${JSON.stringify({ type: 'order.paid', data: { id: 'pol_ord_9', subscription_id: SUB } })}::jsonb,
          now() - interval '1 day')`;
    await sql.unsafe('analyze');

    // And 0079, on its own, as the 0.0.29 deploy applies it.
    await apply(journal.slice(last, last + 1), true);
    await sql.unsafe('analyze');
  }, 240_000);

  afterAll(async () => {
    console.log(
      [
        `\n  migration 0079 over ${String(USERS)} subscriptions and ${String(WEBHOOKS)} webhooks: ${totalMs.toFixed(0)} ms`,
        ...timings
          .filter((t) => t.ms >= 1)
          .map((t) => `    ${t.ms.toFixed(1).padStart(7)} ms  ${t.statement}`),
      ].join('\n'),
    );
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  it('renames without losing anything, and what was there is Polar’s', async () => {
    const [sub] = await scratch.db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.providerSubscriptionId, SUB))
      .limit(1);
    expect(sub).toMatchObject({
      provider: 'polar',
      providerSubscriptionId: SUB,
      providerCustomerId: 'pol_cus_0',
      amount: 499,
      currency: 'usd',
    });
    const [guildSub] = await scratch.db.select().from(schema.guildSubscriptions).limit(1);
    expect(guildSub).toMatchObject({
      provider: 'polar',
      providerSubscriptionId: GUILD_SUB,
      providerCustomerId: null,
    });
    const [pass] = await scratch.db.select().from(schema.overturePasses).limit(1);
    expect(pass).toMatchObject({
      provider: 'polar',
      providerPaymentId: ORDER,
      providerCustomerId: 'pol_cus_0',
    });
    const [counted] = await scratch.sql<{ count: string }[]>`
      select count(*)::text as count from processed_webhooks where provider = 'polar'`;
    expect(Number(counted?.count)).toBe(WEBHOOKS + 2);
  });

  it('0.0.28, still running during the deploy, reads its old column names', async () => {
    // What every 0.0.28 READY asks (`mySubscriptionRow`, Drizzle names every column).
    const rows = await scratch.sql<{ polar_subscription_id: string; polar_customer_id: string }[]>`
      select polar_subscription_id, polar_customer_id from subscriptions
      where user_id = ${OWNER.toString()} order by id desc limit 10`;
    expect(rows).toEqual([{ polar_subscription_id: SUB, polar_customer_id: 'pol_cus_0' }]);
    const [guildSub] = await scratch.sql<{ polar_subscription_id: string }[]>`
      select polar_subscription_id from guild_subscriptions limit 1`;
    expect(guildSub?.polar_subscription_id).toBe(GUILD_SUB);
    const [pass] = await scratch.sql<{ polar_order_id: string }[]>`
      select polar_order_id from overture_passes where polar_order_id = ${ORDER} limit 1`;
    expect(pass?.polar_order_id).toBe(ORDER);
    // Read-only copies: 0.0.28 can't write a Polar subscription in those minutes.
    await expect(
      scratch.sql`update subscriptions set polar_customer_id = 'x' where provider_subscription_id = ${SUB}`,
    ).rejects.toMatchObject({ code: '428C9' });
  });

  it('keeps the unique constraints, with their new names', async () => {
    const constraints = await scratch.sql<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid::regclass::text in
        ('subscriptions', 'guild_subscriptions', 'overture_passes', 'billing_customers')
        and contype = 'u'
      order by conname`;
    expect(constraints.map((c) => c.conname)).toEqual([
      'billing_customers_stripeCustomerId_unique',
      'guild_subscriptions_providerSubscriptionId_unique',
      'overture_passes_providerPaymentId_unique',
      'subscriptions_providerSubscriptionId_unique',
    ]);
    await expect(
      scratch.sql`insert into subscriptions (id, user_id, provider_subscription_id,
          provider_customer_id, plan, status, currency)
        values (700000000000000001, ${OWNER.toString()}, ${SUB}, 'cus_1', 'pro', 'active', 'eur')`,
    ).rejects.toMatchObject({
      code: '23505',
      constraint_name: 'subscriptions_providerSubscriptionId_unique',
    });
  });

  it('a new row is Stripe’s if the API says so, and always says its currency', async () => {
    await scratch.db.insert(schema.subscriptions).values({
      id: 700000000000000002n,
      userId: OWNER + 1n,
      provider: 'stripe',
      providerSubscriptionId: 'sub_Stripe0001',
      providerCustomerId: 'cus_Stripe0001',
      plan: 'pro',
      status: 'active',
      currency: 'eur',
    });
    const [row] = await scratch.sql<{ provider: string; polar_subscription_id: string }[]>`
      select provider, polar_subscription_id from subscriptions
      where provider_subscription_id = 'sub_Stripe0001'`;
    expect(row).toEqual({ provider: 'stripe', polar_subscription_id: 'sub_Stripe0001' });
    // Without Polar's `'usd'` default, a row without a currency is a bug, not a dollar.
    await expect(
      scratch.sql`insert into guild_subscriptions (id, guild_id, subscriber_user_id,
          provider_subscription_id, tier, status)
        values (700000000000000003, ${GUILD.toString()}, ${OWNER.toString()}, 'sub_NoCurrency', 2,
          'active')`,
    ).rejects.toMatchObject({ code: '23502', column_name: 'currency' });
    await expect(
      scratch.sql`insert into processed_webhooks (event_id, type, payload, provider)
        values ('evt_bad', 'x', '{}', 'paddle')`,
    ).rejects.toMatchObject({ code: '22P02' });
  });

  it('billing_customers: one Stripe customer per person, gone with the account', async () => {
    const person = OWNER + 5n;
    await scratch.db
      .insert(schema.billingCustomers)
      .values({ userId: person, stripeCustomerId: 'cus_Person0005' });
    await expect(
      scratch.db
        .insert(schema.billingCustomers)
        .values({ userId: OWNER + 6n, stripeCustomerId: 'cus_Person0005' }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    await expect(
      scratch.db
        .insert(schema.billingCustomers)
        .values({ userId: person, stripeCustomerId: 'cus_Other' }),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    await scratch.sql`delete from subscriptions where user_id = ${person.toString()}`;
    await scratch.sql`delete from users where id = ${person.toString()}`;
    const left = await scratch.db
      .select()
      .from(schema.billingCustomers)
      .where(eq(schema.billingCustomers.userId, person))
      .limit(1);
    expect(left).toEqual([]);
  });

  it('the history index finds Polar’s and Stripe’s webhooks of a subscription', async () => {
    const stripeSub = 'sub_History0001';
    const event = (id: string, type: string, object: Record<string, unknown>, ago: string) =>
      scratch.sql`insert into processed_webhooks (event_id, type, payload, provider, received_at)
        values (${id}, ${type}, ${JSON.stringify({ id, type, data: { object } })}::jsonb,
          'stripe', now() - ${ago}::interval)`;
    await event(
      'evt_1',
      'checkout.session.completed',
      { id: 'cs_1', subscription: stripeSub },
      '5 minutes',
    );
    await event(
      'evt_2',
      'customer.subscription.created',
      { id: stripeSub, customer: 'cus_1' },
      '4 minutes',
    );
    await event(
      'evt_3',
      'invoice.paid',
      { id: 'in_1', parent: { subscription_details: { subscription: stripeSub } } },
      '3 minutes',
    );
    await event('evt_4', 'customer.subscription.updated', { id: stripeSub }, '2 minutes');
    // Another subscription's invoice and a pass's charge: not in its history.
    await event('evt_5', 'invoice.paid', { id: 'in_2', parent: null }, '1 minute');
    await event('evt_6', 'charge.refunded', { id: 'ch_1' }, '1 minute');

    // The panel's query (admin-billing.ts, `subscriptionDetails`), as Drizzle writes it.
    const history = (id: string) =>
      scratch.db
        .select({ eventId: schema.processedWebhooks.eventId })
        .from(schema.processedWebhooks)
        .where(drizzleSql`${schema.webhookSubscriptionId} = ${id}`)
        .orderBy(desc(schema.processedWebhooks.receivedAt))
        .limit(100);
    expect((await history(stripeSub)).map((w) => w.eventId)).toEqual([
      'evt_4',
      'evt_3',
      'evt_2',
      'evt_1',
    ]);
    expect((await history(SUB)).map((w) => w.eventId)).toEqual([
      'msg_polar_order',
      'msg_polar_sub',
    ]);

    // And it goes through the index, not over the 10,000 webhooks.
    const query = history(stripeSub).toSQL();
    const plan = await scratch.sql.unsafe<{ 'QUERY PLAN': string }[]>(
      `explain ${query.sql}`,
      query.params as never[],
    );
    expect(plan.map((line) => line['QUERY PLAN']).join('\n')).toContain(
      'processed_webhooks_subscription_idx',
    );
  });

  it('takes what an additive migration takes: well under a second for thousands of rows', () => {
    expect(timings.length).toBeGreaterThan(10);
    expect(totalMs).toBeLessThan(5000);
  });
});

import { randomUUID } from 'node:crypto';

import { eq, schema } from '@klang/db';
import { PRICES, type Product } from '@klang/shared';
import { stripeId } from '@klang/shared/stripe-testing';
import { beforeAll, describe, expect, it } from 'vitest';

import { saveSubscription } from './billing.js';
import { db } from './db.js';
import { valkey } from './valkey.js';

/**
 * Subscriptions from the outside (docs/06): what a plan or a tier does once it's paid, against
 * the real API. The plans are written the way Stripe's webhooks write them after reading the
 * subscription (`saveSubscription`, in this process): the webhooks themselves, their signature,
 * their order and refunds, are in stripe-webhooks.test.ts. What matters here (docs/07): that a
 * server's tier goes up and down by itself, the grace of a missed payment, and what each plan
 * unlocks.
 *
 * Needs the infrastructure and the API running (`pnpm dev`).
 */
/** The API in `.env` (`BETTER_AUTH_URL` is its public URL), as in the other tests. */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `f${suffix}`,
      displayName: 'Paga',
      email: `f${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  };
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * A Stripe subscription as `stripe-webhooks.ts` writes it once it has read it: what it gives is
 * the same, without reaching Stripe. Returns its id, to write it again (a renewal, a
 * cancellation…) with the same one.
 */
async function subscribe(data: {
  userId: string;
  product: Product;
  id?: string;
  guildId?: string;
  status?: 'active' | 'past_due' | 'canceled' | 'expired';
  cancelAtPeriodEnd?: boolean;
  periodEnd?: Date;
  pastDueSince?: Date | null;
  /** When it was read: an older read doesn't overwrite a newer one. */
  version?: Date;
}): Promise<string> {
  const id = data.id ?? stripeId('sub');
  await saveSubscription({
    provider: 'stripe',
    id,
    customerId: `cus_test_${data.userId}`,
    product: data.product,
    userId: BigInt(data.userId),
    guildId: data.guildId === undefined ? null : BigInt(data.guildId),
    status: data.status ?? 'active',
    pastDueSince: data.pastDueSince ?? null,
    currentPeriodEnd: data.periodEnd ?? new Date(Date.now() + 30 * DAY),
    cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false,
    amount: PRICES[data.product].month,
    currency: 'eur',
    recurringInterval: 'month',
    pendingProduct: null,
    pendingInterval: null,
    pendingAppliesAt: null,
    version: data.version ?? new Date(),
  });
  return id;
}

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = await read();
  while (!ok(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    last = await read();
  }
  return last;
}

describe('Polar’s old webhook (0.0.29)', () => {
  it('answers 410 Gone and stores nothing: Polar is history', async () => {
    const id = `msg_${randomUUID()}`;
    const response = await fetch(`${API}/webhooks/polar`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': Math.floor(Date.now() / 1000).toString(),
        'webhook-signature': 'v1,whatever',
      },
      body: JSON.stringify({ type: 'subscription.active', data: {} }),
    });
    expect(response.status).toBe(410);
    const stored = await db
      .select({ eventId: schema.processedWebhooks.eventId })
      .from(schema.processedWebhooks)
      .where(eq(schema.processedWebhooks.eventId, id))
      .limit(1);
    expect(stored).toHaveLength(0);
  });
});

describe('what a paid plan or tier does', () => {
  let ana: User;
  let byAna: ReturnType<typeof as>;

  beforeAll(async () => {
    ana = await createUser();
    byAna = as(ana);
  }, 30_000);

  async function newGuild(): Promise<{ id: string; general: string }> {
    const created = await byAna('POST', '/api/v1/guilds', { name: 'De pago' });
    const body = created.body as { id: string; channels: { id: string }[] };
    return { id: body.id, general: body.channels[0]?.id ?? '' };
  }

  const tierOf = async (guildId: string) =>
    (await byAna('GET', `/api/v1/guilds/${guildId}`)).body as {
      tier: number;
      tierExpiresAt: string | null;
    };

  it('a tier raises the server, and writing it again duplicates nothing', async () => {
    const guild = await newGuild();
    const id = stripeId('sub');
    for (let i = 0; i < 3; i++) {
      await subscribe({ id, userId: ana.id, product: 'tier2', guildId: guild.id });
    }
    expect(await tierOf(guild.id)).toMatchObject({ tier: 2, tierExpiresAt: null });
    const rows = await db
      .select({ id: schema.guildSubscriptions.id })
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.providerSubscriptionId, id))
      .limit(5);
    expect(rows).toHaveLength(1);
    const billing = (await byAna('GET', '/api/v1/billing')).body as {
      servers: { guildId: string }[];
    };
    expect(billing.servers.some((s) => s.guildId === guild.id)).toBe(true);
  }, 30_000);

  it("whoever pays a tier hears about it in their sessions even if the tier doesn't change (a renewal)", async () => {
    const guild = await newGuild();
    const id = await subscribe({ userId: ana.id, product: 'tier1', guildId: guild.id });
    expect((await tierOf(guild.id)).tier).toBe(1);

    const listener = valkey.duplicate();
    const events: string[] = [];
    listener.on('message', (_channel: string, message: string) => {
      events.push((JSON.parse(message) as { event: string }).event);
    });
    await listener.subscribe(`user:${ana.id}`);
    try {
      // It renews: the period moves forward and the tier stays the same, without
      // GUILD_TIER_UPDATE.
      await subscribe({
        id,
        userId: ana.id,
        product: 'tier1',
        guildId: guild.id,
        periodEnd: new Date(Date.now() + 60 * DAY),
      });
      const arrived = await waitFor(
        () => Promise.resolve(events),
        (e) => e.includes('SUBSCRIPTION_UPDATE'),
      );
      expect(arrived).toContain('SUBSCRIPTION_UPDATE');
    } finally {
      await listener.quit();
    }
  }, 30_000);

  it("canceling keeps the tier until the end of the period; an older read doesn't overwrite it", async () => {
    const guild = await newGuild();
    const end = new Date(Date.now() + 10 * DAY);
    const base = { userId: ana.id, product: 'tier1' as const, guildId: guild.id, periodEnd: end };
    const id = await subscribe(base);
    expect((await tierOf(guild.id)).tier).toBe(1);

    await subscribe({ ...base, id, status: 'canceled', cancelAtPeriodEnd: true });
    const canceled = await tierOf(guild.id);
    expect(canceled.tier).toBe(1);
    expect(new Date(canceled.tierExpiresAt ?? 0).getTime()).toBe(end.getTime());

    // A read from before canceling is written late: it doesn't undo the cancellation.
    await subscribe({ ...base, id, version: new Date(Date.now() - DAY) });
    expect((await tierOf(guild.id)).tierExpiresAt).not.toBeNull();

    // And when Stripe says it ended, the tier goes.
    await subscribe({ ...base, id, status: 'expired', cancelAtPeriodEnd: true });
    expect((await tierOf(guild.id)).tier).toBe(0);
  }, 30_000);

  it('the individual plan raises the upload limit, and a missed payment has 3 days of grace', async () => {
    const other = await createUser();
    const byOther = as(other);
    const guild = (await byOther('POST', '/api/v1/guilds', { name: 'Mío' })).body as {
      channels: { id: string }[];
    };
    const channel = guild.channels[0]?.id ?? '';
    const request = (megabytes: number) =>
      byOther('POST', `/api/v1/channels/${channel}/attachments`, {
        filename: 'video.mp4',
        contentType: 'video/mp4',
        sizeBytes: megabytes * 1024 * 1024,
      });

    const withoutPlan = await request(60);
    expect(withoutPlan.status).toBe(413);
    expect(withoutPlan.body?.['code']).toBe(6001);

    const id = await subscribe({ userId: other.id, product: 'plus' });
    const plan = async () =>
      ((await byOther('GET', '/api/v1/billing')).body as { subscription: { plan: string } | null })
        .subscription?.plan;
    expect(await plan()).toBe('plus');
    expect((await request(60)).status).toBe(200);
    expect((await request(150)).status).toBe(413);

    // Unpaid since yesterday: still on Plus, and it's known until when.
    await subscribe({
      id,
      userId: other.id,
      product: 'plus',
      status: 'past_due',
      pastDueSince: new Date(Date.now() - DAY),
    });
    const inGrace = (
      (await byOther('GET', '/api/v1/billing')).body as {
        subscription: { plan: string; status: string; pastDueUntil: string | null };
      }
    ).subscription;
    expect(inGrace.status).toBe('past_due');
    expect(inGrace.plan).toBe('plus');
    expect(new Date(inGrace.pastDueUntil ?? 0).getTime()).toBeGreaterThan(Date.now() + DAY);

    // Unpaid for 4 days: the grace is over.
    await subscribe({
      id,
      userId: other.id,
      product: 'plus',
      status: 'past_due',
      pastDueSince: new Date(Date.now() - 4 * DAY),
    });
    expect(await plan()).toBe('free');
    expect((await request(60)).status).toBe(413);
  }, 60_000);

  it('Pro applies its Tier 1 to a server', async () => {
    const other = await createUser();
    const byOther = as(other);
    const guild = (await byOther('POST', '/api/v1/guilds', { name: 'Con Pro' })).body as {
      id: string;
    };
    expect((await byOther('PUT', '/api/v1/billing/boost', { guildId: guild.id })).status).toBe(403);

    await subscribe({ userId: other.id, product: 'pro' });
    expect((await byOther('PUT', '/api/v1/billing/boost', { guildId: guild.id })).status).toBe(204);
    const tier = async () =>
      ((await byOther('GET', `/api/v1/guilds/${guild.id}`)).body as { tier: number }).tier;
    expect(await tier()).toBe(1);

    expect((await byOther('PUT', '/api/v1/billing/boost', { guildId: null })).status).toBe(204);
    expect(await tier()).toBe(0);
  }, 60_000);

  it('Plus sets the badge and allows uploading an animated avatar; when it ends, they go', async () => {
    const other = await createUser();
    const byOther = as(other);
    const flags = async () =>
      BigInt(((await byOther('GET', '/api/v1/users/@me')).body as { flags: string }).flags);
    const SUBSCRIBER = 1n << 3n;
    expect((await flags()) & SUBSCRIBER).toBe(0n);
    expect(
      (await byOther('POST', '/api/v1/users/@me/avatar', { format: 'gif', size: 100 })).status,
    ).toBe(403);

    const id = await subscribe({ userId: other.id, product: 'plus' });
    expect((await flags()) & SUBSCRIBER).toBe(SUBSCRIBER);
    expect(
      (await byOther('POST', '/api/v1/users/@me/avatar', { format: 'gif', size: 100 })).status,
    ).toBe(200);

    await subscribe({ id, userId: other.id, product: 'plus', status: 'expired' });
    expect((await flags()) & SUBSCRIBER).toBe(0n);
  }, 30_000);

  it('an anonymous account cannot buy', async () => {
    const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
      method: 'POST',
      headers: ORIGIN,
      body: '{}',
    });
    const cookie = signUp.headers
      .getSetCookie()
      .map((v) => v.split(';')[0])
      .join('; ');
    const attempt = await fetch(`${API}/api/v1/billing/checkout`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({ product: 'plus', interval: 'month' }),
    });
    // 403 "sign up" or 503 if billing isn't configured in this environment.
    expect([403, 503]).toContain(attempt.status);
  });
});

/**
 * Managing from Klang (docs/06, changing plans): what's refused before reaching Stripe. The
 * changes themselves are in manage-subscription.test.ts (a fake Stripe) and
 * manage-subscription-live.test.ts (test mode); Polar's history, there too.
 */
describe('managing a subscription', () => {
  let ana: User;
  let byAna: ReturnType<typeof as>;

  beforeAll(async () => {
    ana = await createUser();
    byAna = as(ana);
  }, 30_000);

  it('with nothing paid there is nothing to manage', async () => {
    const other = as(await createUser());
    for (const [method, path] of [
      ['PUT', '/api/v1/billing/subscription'],
      ['POST', '/api/v1/billing/subscription/cancel'],
      ['POST', '/api/v1/billing/subscription/resume'],
      ['DELETE', '/api/v1/billing/subscription/pending-change'],
    ] as const) {
      const r = await other(
        method,
        path,
        method === 'PUT' ? { product: 'pro', interval: 'month' } : undefined,
      );
      expect(r.status).toBe(404);
      expect(r.body?.['code']).toBe(5008);
    }
  }, 30_000);

  it('each route only accepts its family: a plan does not turn into a tier', async () => {
    const r = await byAna('PUT', '/api/v1/billing/subscription', {
      product: 'tier1',
      interval: 'month',
    });
    expect(r.status).toBe(400);
  });

  it("a server's tier is only managed by whoever pays it", async () => {
    const created = await byAna('POST', '/api/v1/guilds', { name: 'Lo pago yo' });
    const guildId = (created.body as { id: string }).id;
    await subscribe({ userId: ana.id, product: 'tier1', guildId });
    const other = as(await createUser());
    const foreign = await other('POST', `/api/v1/billing/guilds/${guildId}/subscription/cancel`);
    expect(foreign.status).toBe(404);
    // And a tier doesn't turn into a plan.
    const plan = await byAna('PUT', `/api/v1/billing/guilds/${guildId}/subscription`, {
      product: 'pro',
      interval: 'month',
    });
    expect(plan.status).toBe(400);
  }, 30_000);

  it('deleting a server ends the tiers paid for it', async () => {
    const created = await byAna('POST', '/api/v1/guilds', { name: 'Se va' });
    const guildId = (created.body as { id: string }).id;
    await subscribe({ userId: ana.id, product: 'tier2', guildId });
    const before = (await byAna('GET', '/api/v1/billing')).body as {
      servers: { guildId: string }[];
    };
    expect(before.servers.some((x) => x.guildId === guildId)).toBe(true);
    // Stripe doesn't have this test subscription (or billing is off): nothing to refund. The
    // refunds themselves, in stripe-refunds.test.ts.
    expect((await byAna('DELETE', `/api/v1/guilds/${guildId}`)).status).toBe(204);
    const after = (await byAna('GET', '/api/v1/billing')).body as {
      servers: { guildId: string }[];
    };
    expect(after.servers.some((x) => x.guildId === guildId)).toBe(false);
  }, 30_000);
});

describe('the tier from another source', () => {
  it('whoever pays sees the tier the server would have without theirs', async () => {
    const ana = await createUser();
    const luis = await createUser();
    const byAna = as(ana);
    const byLuis = as(luis);
    const created = await byAna('POST', '/api/v1/guilds', { name: 'Entre dos' });
    const guildId = (created.body as { id: string }).id;
    await subscribe({ userId: ana.id, product: 'tier1', guildId });
    await subscribe({ userId: luis.id, product: 'tier2', guildId });
    interface BillingList {
      servers: { guildId: string; tierFromElsewhere: number }[];
    }
    const ofGuild = (f: BillingList) => f.servers.find((x) => x.guildId === guildId);
    // Ana pays Tier 1 on a server Luis already gives Tier 2: hers adds nothing.
    const hers = (await byAna('GET', '/api/v1/billing')).body as unknown as BillingList;
    expect(ofGuild(hers)?.tierFromElsewhere).toBe(2);
    const his = (await byLuis('GET', '/api/v1/billing')).body as unknown as BillingList;
    expect(ofGuild(his)?.tierFromElsewhere).toBe(1);
  }, 30_000);
});

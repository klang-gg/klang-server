import { randomUUID } from 'node:crypto';

import { and, desc, eq, schema } from '@klang/db';
import {
  ErrorCode,
  UserFlag,
  hasUserFlag,
  type AdminUserBilling,
  type AdminServerBilling,
  type AdminGrant,
  type AdminMetrics,
  type AdminPage,
  type AdminPaymentsPage,
  type AdminSubscription,
  type AdminSubscriptionRow,
  type Billing,
  generate,
} from '@klang/shared';
import { stripeId } from '@klang/shared/stripe-testing';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { saveSubscription, sweepExpired } from './billing.js';
import { db, sql } from './db.js';
import type { StaffAction } from './staff.js';
import { valkey } from './valkey.js';

/**
 * Billing in the staff panel against the real API (the one in `.env`): who can do it,
 * that everything ends up in the staff audit log and that a granted plan changes the
 * plan, the tier and the limits —and removing it brings them back—, notifying through
 * the gateway.
 *
 * Needs the infrastructure and the API running. The staff role and 2FA are set directly
 * in the database: how they're obtained is already covered by the panel's e2e tests.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PANEL = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

/** What an API error response carries. */
interface WithError {
  readonly code?: number;
}

async function createUser(registered = true): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  if (!registered) return { cookie, id: me.id, username: me.username };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `c${suffix}`,
      displayName: 'Cobro',
      email: `c${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id, username: `c${suffix}` };
}

/** On the staff, with 2FA on (in the database: the real flow is covered by the e2e tests). */
async function makeStaff(user: User, role: 'admin' | 'moderator'): Promise<void> {
  await db.insert(schema.staffMembers).values({ userId: BigInt(user.id), role });
  await db
    .update(schema.users)
    .set({ twoFactorEnabled: true })
    .where(eq(schema.users.id, BigInt(user.id)));
  // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, BigInt(user.id)));
}

function actingAs(user: User, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in the panel's client
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...origin, 'content-type': 'application/json', cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function auditLogOf(staffId: string, action: StaffAction) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.staffId, BigInt(staffId)),
        eq(schema.staffAuditLogs.action, action),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(20);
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

/**
 * A subscription charged through Polar before 0.0.29, as it was left (history): its row, and the
 * webhook Polar sent for it in `processed_webhooks`. Polar can't send anything any more
 * (`/webhooks/polar` answers 410), so it's written directly.
 */
async function polarHistory(userId: string, polarId: string): Promise<void> {
  const now = Date.now();
  await db.insert(schema.subscriptions).values({
    id: generate(),
    userId: BigInt(userId),
    provider: 'polar',
    providerSubscriptionId: polarId,
    providerCustomerId: randomUUID(),
    plan: 'pro',
    status: 'active',
    amount: 999,
    currency: 'usd',
    recurringInterval: 'month',
    currentPeriodEnd: new Date(now + 30 * DAY),
    cancelAtPeriodEnd: false,
  });
  await db.insert(schema.processedWebhooks).values({
    eventId: `msg_${randomUUID()}`,
    provider: 'polar',
    type: 'subscription.active',
    payload: {
      type: 'subscription.active',
      data: {
        id: polarId,
        status: 'active',
        amount: 999,
        currency: 'usd',
        cancel_at_period_end: false,
        current_period_end: new Date(now + 30 * DAY).toISOString(),
        modified_at: new Date(now).toISOString(),
      },
    },
    processedAt: new Date(now),
  });
}

interface Tier {
  readonly tier: number;
  readonly tierExpiresAt: string | null;
}

describe('billing in the staff panel', () => {
  let admin: User;
  let moderator: User;
  let ana: User;
  let asAdmin: ReturnType<typeof actingAs>;
  let asModerator: ReturnType<typeof actingAs>;
  let asAna: ReturnType<typeof actingAs>;
  /** Ana's server and its text channel. */
  let server: string;
  let general: string;
  /** What reaches the gateways through Valkey for Ana and for her server. */
  const events: { channel: string; event: string; data: unknown }[] = [];
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

  const noticeOf = (event: string) =>
    waitFor(
      () => Promise.resolve(events.find((e) => e.event === event)),
      (e) => e !== undefined,
    );
  const anaPlan = async () => (await asAna<Billing>('GET', '/api/v1/billing')).body.subscription;
  const anaFlags = async () =>
    (await asAna<{ flags: string }>('GET', '/api/v1/users/@me')).body.flags;
  const serverTier = async () => (await asAna<Tier>('GET', `/api/v1/guilds/${server}`)).body;

  beforeAll(async () => {
    [admin, moderator, ana] = await Promise.all([createUser(), createUser(), createUser()]);
    await makeStaff(admin, 'admin');
    await makeStaff(moderator, 'moderator');
    asAdmin = actingAs(admin, PANEL);
    asModerator = actingAs(moderator, PANEL);
    asAna = actingAs(ana);
    const created = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Regalado' },
    );
    server = created.body.id;
    general = created.body.channels.find((c) => c.type === 'text')?.id ?? '';

    await listener.subscribe(`user:${ana.id}`, `guild:${server}`);
    listener.on('message', (channel: string, message: string) => {
      const { event, data } = JSON.parse(message) as { event: string; data: unknown };
      events.push({ channel, event, data });
    });
  }, 30_000);

  afterAll(async () => {
    listener.disconnect();
    await sql.end();
    valkey.disconnect();
  });

  const upload = (megabytes: number) =>
    asAna('POST', `/api/v1/channels/${general}/attachments`, {
      filename: 'video.mp4',
      contentType: 'video/mp4',
      sizeBytes: megabytes * MB,
    });

  it("is admins only: a moderator (or anyone) can't see or touch anything", async () => {
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/admin/v1/subscriptions'],
      ['GET', `/api/admin/v1/users/${ana.id}/billing`],
      ['GET', `/api/admin/v1/users/${ana.id}/payments`],
      ['GET', '/api/admin/v1/subscriptions/1/payments'],
      ['GET', `/api/admin/v1/guilds/${server}/billing`],
      ['GET', '/api/admin/v1/grants'],
      [
        'POST',
        '/api/admin/v1/grants',
        { userId: ana.id, plan: 'pro', until: null, reason: 'Por probar' },
      ],
      ['POST', '/api/admin/v1/subscriptions/1/cancel', { reason: 'Por probar' }],
      ['POST', '/api/admin/v1/subscriptions/1/revoke', { reason: 'Por probar' }],
      [
        'POST',
        '/api/admin/v1/payments/ch_doesnotexist/refund',
        { amount: 100, reason: 'requested_by_customer', comment: 'Por probar' },
      ],
    ];
    for (const [method, route, body] of routes) {
      const byModerator = await asModerator(method, route, body);
      expect(byModerator.status, `${method} ${route}`).toBe(403);
      expect(byModerator.body.code).toBe(ErrorCode.NOT_STAFF);
      expect((await asAna(method, route, body)).status, `${method} ${route}`).toBe(403);
    }
    expect(await auditLogOf(moderator.id, 'plan_grant_create')).toHaveLength(0);
  });

  it('a granted Pro raises the plan, the limits and the badge; removing it brings them back', async () => {
    // To start, free: 60 MB don't fit.
    expect((await upload(60)).status).toBe(413);

    const granted = await asAdmin<AdminGrant>('POST', '/api/admin/v1/grants', {
      userId: ana.id,
      plan: 'pro',
      until: null,
      reason: 'Compensación por la caída del martes',
    });
    expect(granted.status).toBe(201);
    expect(granted.body).toMatchObject({ plan: 'pro', until: null, inForce: true });

    // It stays in the staff audit log, with the reason.
    const [entry] = await auditLogOf(admin.id, 'plan_grant_create');
    expect(entry?.targetId?.toString()).toBe(ana.id);
    expect(entry?.reason).toBe('Compensación por la caída del martes');

    // The web sees it: the plan and the gift, and it arrived through the gateway right away.
    expect(await anaPlan()).toMatchObject({
      plan: 'pro',
      purchased: null,
      gift: { plan: 'pro', until: null },
    });
    expect((await noticeOf('SUBSCRIPTION_UPDATE'))?.data).toMatchObject({
      subscription: { plan: 'pro' },
    });
    expect(hasUserFlag(await anaFlags(), UserFlag.SUBSCRIBER)).toBe(true);

    // The limits: Pro uploads up to 500 MB.
    expect((await upload(60)).status).toBe(200);

    // The panel shows it on the profile, and looking at it is logged.
    const billing = (
      await asAdmin<AdminUserBilling>('GET', `/api/admin/v1/users/${ana.id}/billing`)
    ).body;
    expect(billing.plan).toBe('pro');
    expect(billing.grants).toHaveLength(1);
    expect(await auditLogOf(admin.id, 'billing_view')).not.toHaveLength(0);

    // One active per person.
    const another = await asAdmin('POST', '/api/admin/v1/grants', {
      userId: ana.id,
      plan: 'plus',
      until: null,
      reason: 'Otro más',
    });
    expect(another.status).toBe(409);

    events.length = 0;
    const revoked = await asAdmin('POST', `/api/admin/v1/grants/${granted.body.id}/revoke`, {
      reason: 'Ya no hace falta',
    });
    expect(revoked.status).toBe(204);
    expect((await auditLogOf(admin.id, 'plan_grant_revoke'))[0]?.reason).toBe('Ya no hace falta');
    expect(await anaPlan()).toBeNull();
    expect((await noticeOf('SUBSCRIPTION_UPDATE'))?.data).toEqual({ subscription: null });
    expect((await upload(60)).status).toBe(413);
    expect(hasUserFlag(await anaFlags(), UserFlag.SUBSCRIBER)).toBe(false);

    // Revoking the same thing again does nothing.
    const again = await asAdmin('POST', `/api/admin/v1/grants/${granted.body.id}/revoke`, {
      reason: 'Otra vez',
    });
    expect(again.status).toBe(404);
  }, 30_000);

  it('a granted Tier 2 raises the server for everyone, and removing it lowers it', async () => {
    expect((await upload(200)).status).toBe(413);
    events.length = 0;
    const until = new Date(Date.now() + 30 * DAY).toISOString();
    const granted = await asAdmin<AdminGrant>('POST', '/api/admin/v1/grants', {
      guildId: server,
      tier: 2,
      until: until,
      reason: 'Servidor de un creador',
    });
    expect(granted.status).toBe(201);

    const tier = await serverTier();
    expect(tier.tier).toBe(2);
    expect(new Date(tier.tierExpiresAt ?? 0).getTime()).toBe(new Date(until).getTime());
    expect((await noticeOf('GUILD_TIER_UPDATE'))?.data).toMatchObject({
      guildId: server,
      tier: 2,
    });
    // Ana is free, but in her Tier 2 server she uploads up to 250 MB.
    expect((await upload(200)).status).toBe(200);

    const billing = (
      await asAdmin<AdminServerBilling>('GET', `/api/admin/v1/guilds/${server}/billing`)
    ).body;
    expect(billing.tier).toBe(2);
    expect(billing.grants[0]).toMatchObject({ tier: 2, inForce: true });

    const revoked = await asAdmin('POST', `/api/admin/v1/grants/${granted.body.id}/revoke`, {
      reason: 'Fin del acuerdo',
    });
    expect(revoked.status).toBe(204);
    expect((await serverTier()).tier).toBe(0);
    expect((await upload(200)).status).toBe(413);
  }, 30_000);

  it('a gift with a date expires on its own: the sweep ends it and notifies', async () => {
    const granted = await asAdmin<AdminGrant>('POST', '/api/admin/v1/grants', {
      userId: ana.id,
      plan: 'plus',
      until: new Date(Date.now() + 1500).toISOString(),
      reason: 'Prueba corta',
    });
    expect(granted.status).toBe(201);
    expect((await upload(60)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1700));
    // Even before sweeping, the limits already treat it as expired.
    expect((await upload(60)).status).toBe(413);

    events.length = 0;
    await sweepExpired();
    const [row] = await db
      .select()
      .from(schema.planGrants)
      .where(eq(schema.planGrants.id, BigInt(granted.body.id)))
      .limit(1);
    expect(row?.endedAt).not.toBeNull();
    expect(row?.endedBy).toBeNull();
    expect(events.some((e) => e.event === 'SUBSCRIPTION_UPDATE')).toBe(true);
  }, 30_000);

  it("can't gift to oneself, nor to an unregistered account, nor with a past date", async () => {
    const anonymous = await createUser(false);
    const base = { plan: 'plus', until: null, reason: 'Por probar' };
    const grants = '/api/admin/v1/grants';
    expect((await asAdmin('POST', grants, { ...base, userId: admin.id })).status).toBe(403);
    expect((await asAdmin('POST', grants, { ...base, userId: anonymous.id })).body.code).toBe(
      ErrorCode.ACCOUNT_NOT_CLAIMED,
    );
    const past = new Date(Date.now() - 1000).toISOString();
    expect((await asAdmin('POST', grants, { ...base, userId: ana.id, until: past })).status).toBe(
      400,
    );
    // A plan belongs to a person, and a tier to a server.
    expect((await asAdmin('POST', grants, { ...base, guildId: server })).status).toBe(400);
  });

  it('subscriptions are listed, searched and show their history', async () => {
    const polarId = randomUUID();
    await polarHistory(ana.id, polarId);

    type List = AdminPage<AdminSubscriptionRow>;
    const list = await waitFor(
      async () =>
        (await asAdmin<List>('GET', `/api/admin/v1/subscriptions?q=${ana.username}&product=pro`))
          .body,
      (l) => l.items.length > 0,
    );
    expect(list.items).toHaveLength(1);
    const [row] = list.items;
    // A Polar one, from before 0.0.29: history.
    expect(row).toMatchObject({
      type: 'individual',
      provider: 'polar',
      product: 'pro',
      hasBenefits: true,
    });
    expect(row?.user?.id).toBe(ana.id);

    // By the Polar id too, and with a filter that doesn't match, nothing.
    const byPolar = await asAdmin<List>('GET', `/api/admin/v1/subscriptions?q=${polarId}`);
    expect(byPolar.body.items).toHaveLength(1);
    const ofServer = await asAdmin<List>(
      'GET',
      `/api/admin/v1/subscriptions?q=${polarId}&type=server`,
    );
    expect(ofServer.body.items).toHaveLength(0);

    const detail = (
      await asAdmin<AdminSubscription>('GET', `/api/admin/v1/subscriptions/${row?.id ?? ''}`)
    ).body;
    expect(detail.providerSubscriptionId).toBe(polarId);
    // The currency Polar sent is stored, with the amount in its cents.
    expect(detail).toMatchObject({ amount: 999, currency: 'usd' });
    expect(detail.history[0]).toMatchObject({
      provider: 'polar',
      type: 'subscription.active',
      status: 'active',
    });
    const [viewed] = await auditLogOf(admin.id, 'billing_view');
    expect(viewed?.targetType).toBe('subscription');

    // Polar is history (0.0.29): nothing is done on it, nothing is logged, and its payments aren't
    // read any more.
    for (const action of ['cancel', 'revoke']) {
      const refused = await asAdmin<{ code: number; details: Record<string, string> }>(
        'POST',
        `/api/admin/v1/subscriptions/${row?.id ?? ''}/${action}`,
        { reason: 'Lo pide por correo' },
      );
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe(ErrorCode.BILLING_PROVIDER_ERROR);
      expect(refused.body.details).toHaveProperty('polarHistory');
    }
    expect(await auditLogOf(admin.id, 'subscription_cancel')).toHaveLength(0);
    expect(await auditLogOf(admin.id, 'subscription_revoke')).toHaveLength(0);
    const payments = await asAdmin<AdminPaymentsPage>(
      'GET',
      `/api/admin/v1/subscriptions/${row?.id ?? ''}/payments`,
    );
    expect(payments.status).toBe(200);
    expect(payments.body).toEqual({ items: [], next: null });
  }, 30_000);

  it("someone's payments come from Stripe (never paid, none) and looking at them is logged", async () => {
    // Without a Stripe customer there's nothing to ask Stripe: none, also without billing set up.
    const payments = await asAdmin<AdminPaymentsPage>(
      'GET',
      `/api/admin/v1/users/${ana.id}/payments`,
    );
    expect(payments.status).toBe(200);
    expect(payments.body).toEqual({ items: [], next: null });
    const [viewed] = await auditLogOf(admin.id, 'billing_view');
    expect(viewed?.details).toMatchObject({ what: 'payments', after: null });
    // A cursor that isn't Stripe's: 400.
    const badCursor = await asAdmin('GET', `/api/admin/v1/users/${ana.id}/payments?after=1`);
    expect(badCursor.status).toBe(400);

    // A payment that doesn't exist can't be refunded (503 without Stripe set up).
    const refund = await asAdmin('POST', '/api/admin/v1/payments/ch_doesnotexist/refund', {
      amount: 100,
      reason: 'requested_by_customer',
      comment: 'Por probar',
    });
    expect([404, 503]).toContain(refund.status);
    // Only a charge's id, and only Stripe's reasons (Polar's are read in the history).
    const notACharge = await asAdmin('POST', `/api/admin/v1/payments/${randomUUID()}/refund`, {
      amount: 100,
      reason: 'requested_by_customer',
      comment: 'Por probar',
    });
    expect(notACharge.status).toBe(400);
    const polarReason = await asAdmin('POST', '/api/admin/v1/payments/ch_doesnotexist/refund', {
      amount: 100,
      reason: 'customer_request',
      comment: 'Por probar',
    });
    expect(polarReason.status).toBe(400);
    expect(await auditLogOf(admin.id, 'order_refund')).toHaveLength(0);
  }, 30_000);

  it('MRR is in dollars: a subscription in euros is shown apart, not added up', async () => {
    const inEuros = async () => {
      const m = (await asAdmin<AdminMetrics>('GET', '/api/admin/v1/metrics')).body;
      return (
        m.mrrInOtherCurrencies.find((o) => o.currency === 'eur') ?? { mrr: 0, subscriptions: 0 }
      );
    };
    const before = await inEuros();

    const luis = await createUser();
    // As Stripe's webhook writes it once it has read the subscription (stripe-webhooks.ts).
    await saveSubscription({
      provider: 'stripe',
      id: stripeId('sub'),
      customerId: `cus_test_${luis.id}`,
      product: 'plus',
      userId: BigInt(luis.id),
      guildId: null,
      status: 'active',
      pastDueSince: null,
      currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      cancelAtPeriodEnd: false,
      amount: 499,
      currency: 'eur',
      recurringInterval: 'month',
      pendingProduct: null,
      pendingInterval: null,
      pendingAppliesAt: null,
      version: new Date(),
    });

    const after = await waitFor(inEuros, (e) => e.subscriptions > before.subscriptions);
    expect(after.subscriptions).toBe(before.subscriptions + 1);
    expect(after.mrr).toBe(before.mrr + 499);
    // Stored as Stripe charges it: the currency isn't converted.
    const [row] = await db
      .select({ amount: schema.subscriptions.amount, currency: schema.subscriptions.currency })
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, BigInt(luis.id)))
      .limit(1);
    expect(row).toEqual({ amount: 499, currency: 'eur' });
  }, 30_000);
});

import { eq, schema } from '@klang/db';
import { stripeId } from '@klang/shared/stripe-testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { assignPass, revokePassOfPayment } from './overture.js';
import { replaceStripeApiForTests } from './stripe-api.js';

/**
 * The Overture Pass from outside (docs/06), against the real API. A paid pass is given the way
 * Stripe's `checkout.session.completed` gives it (`assignPass`, in this process) and a full
 * refund revokes it the way `charge.refunded` does (`revokePassOfPayment`); the webhooks
 * themselves are in stripe-webhooks.test.ts. A refund the API would make (no spot left) goes to a
 * fake Stripe here: nothing reaches Stripe's test account. What can't break: the number is given on payment, there are never
 * more than 500 even if payments arrive at once, a number never comes back, and a full refund
 * revokes it along with everything it brought.
 *
 * Needs the infrastructure and the API running (`pnpm dev`). The passes from these tests carry
 * fake payments, `pi_klangtest_…` (`ord_…` before 0.0.29), and are removed at the start and at
 * the end; any real ones in the development database aren't touched.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };
const LANDING = process.env['LANDING_ORIGIN'] ?? 'http://localhost:4400';

interface User {
  readonly cookie: string;
  readonly id: string;
}

async function createUser(registered = true): Promise<User> {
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
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `o${suffix}`,
        displayName: 'Fundadora',
        email: `o${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  return { cookie, id: me.id };
}

function actingAs(user: User) {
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

/** A fake payment of the pass: removed by `cleanUp`. */
function paymentId(): string {
  return stripeId('pi_klangtest');
}

/** A paid pass, as Stripe's `checkout.session.completed` gives it (stripe-webhooks.ts). */
async function pay(id: string, userId: string): Promise<void> {
  await assignPass({
    provider: 'stripe',
    id,
    customerId: `cus_test_${userId}`,
    userId,
    amount: 24_900,
    currency: 'eur',
  });
}

/** What the API would refund here, to a fake Stripe. */
let refunded: string[] = [];
let restoreStripe: () => void = () => undefined;
beforeEach(() => {
  refunded = [];
  restoreStripe = replaceStripeApiForTests({
    invoiceOfPayment: () => Promise.resolve(null),
    refund: (input) => {
      refunded.push(input.paymentIntent);
      return Promise.resolve();
    },
  });
});
afterEach(() => {
  restoreStripe();
});

async function waitUntil<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  let last = await read();
  while (!ok(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    last = await read();
  }
  return last;
}

interface Pass {
  number: number;
  showBadge: boolean;
  codes: { code: string; redeemedBy: { id: string } | null }[];
  server: { guildId: string } | null;
  nextChangeAt: string | null;
}

async function myPass(user: User): Promise<Pass | null> {
  const { body } = await actingAs(user)('GET', '/api/v1/overture/me');
  return (body?.['pass'] as Pass | null | undefined) ?? null;
}

async function myPlan(user: User): Promise<string> {
  const { body } = await actingAs(user)('GET', '/api/v1/billing');
  return (body?.['subscription'] as { plan?: string } | null)?.plan ?? 'free';
}

async function buy(user: User): Promise<Pass & { paymentId: string }> {
  const id = paymentId();
  await pay(id, user.id);
  const pass = await myPass(user);
  if (!pass) throw new Error('The pass did not arrive.');
  return { ...pass, paymentId: id };
}

/**
 * Removes the fake passes (`pi_klangtest_…`, and `ord_…` from before 0.0.29, with their
 * codes) and what they copied, and leaves
 * the counter after the last one remaining. It used to wipe everything, taking with it the
 * real passes the app was being tried out with locally.
 */
async function cleanUp(): Promise<void> {
  const removed = await sql<{ number: number; user_id: string | null }[]>`
    delete from overture_passes
    where starts_with(provider_payment_id, 'pi_klangtest_') or starts_with(provider_payment_id, 'ord_')
    returning number, user_id`;
  const numbers = removed.map((p) => p.number);
  const users = removed.flatMap((p) => (p.user_id === null ? [] : [p.user_id]));
  if (users.length > 0) {
    await sql`update users set overture_badge = null where id in ${sql(users)}`;
  }
  if (numbers.length > 0) {
    await sql`update guilds set overture_booster_id = null, overture_booster_number = null
      where overture_booster_number in ${sql(numbers)}`;
  }
  await sql`update overture_counter set next_number = (select coalesce(max(number), 0) + 1 from overture_passes) where id = 1`;
}

async function nextNumber(): Promise<number> {
  const [row] = await sql<
    { next_number: number }[]
  >`select next_number from overture_counter where id = 1`;
  return row?.next_number ?? 1;
}

beforeAll(cleanUp);
afterAll(cleanUp);

describe('the Overture Pass', () => {
  it('a confirmed payment gives the number, three codes, the badge and Pro', async () => {
    const ana = await createUser();
    const next = await nextNumber();
    const pass = await buy(ana);
    expect(pass.number).toBe(next);
    expect(pass.codes).toHaveLength(3);
    expect(pass.showBadge).toBe(true);
    expect(await myPlan(ana)).toBe('pro');

    const { body: me } = await actingAs(ana)('GET', '/api/v1/users/@me');
    expect(me?.['overture']).toBe(next);

    // Hiding it removes the number from the profile, not the pass.
    const hidden = await actingAs(ana)('PATCH', '/api/v1/overture/me', { showBadge: false });
    expect(hidden.status).toBe(200);
    const { body: noBadge } = await actingAs(ana)('GET', '/api/v1/users/@me');
    expect(noBadge?.['overture']).toBeNull();
    expect(await myPlan(ana)).toBe('pro');
  }, 30_000);

  it('the same payment twice (Stripe retries) doesn’t give another number', async () => {
    const luis = await createUser();
    const id = paymentId();
    await pay(id, luis.id);
    await pay(id, luis.id);
    expect(await myPass(luis)).not.toBeNull();
    const theirs = await db
      .select()
      .from(schema.overturePasses)
      .where(eq(schema.overturePasses.providerPaymentId, id));
    expect(theirs).toHaveLength(1);
    expect(refunded).toEqual([]);
  }, 30_000);

  it('500 at most, even if the last ones are paid at once; with no spot there’s no pass', async () => {
    await sql`update overture_counter set next_number = 499 where id = 1`;
    const buyers = await Promise.all([createUser(), createUser(), createUser()]);
    const ids = buyers.map(() => paymentId());
    await Promise.all(buyers.map((u, i) => pay(ids[i] ?? '', u.id)));
    const final = (await Promise.all(buyers.map(myPass))).filter((p) => p !== null);
    expect(final.map((p) => p.number).sort()).toEqual([499, 500]);
    // The one left without a spot is refunded in full, at once.
    expect(refunded).toHaveLength(1);
    expect(ids).toContain(refunded[0]);

    // The public data has a 10 s memory in the API: we wait for it to count it.
    const state = await waitUntil(
      async () =>
        (await (await fetch(`${API}/api/v1/overture`)).json()) as {
          sold: number;
          left: number;
        },
      (e) => e.sold === 500,
      15_000,
    );
    expect(state.sold).toBe(500);
    expect(state.left).toBe(0);
    // And back to how it was for the rest of the tests.
    await cleanUp();
  }, 30_000);

  it('a code is one month of Plus, single-use, and not for someone who already has a plan', async () => {
    const owner = await createUser();
    const pass = await buy(owner);
    const code = pass.codes[0]?.code ?? '';

    // The owner already has Pro: it's no good to her.
    const own = await actingAs(owner)('POST', '/api/v1/gift-codes/redeem', { code });
    expect(own.status).toBe(403);

    const friend = await createUser();
    const redemption = await actingAs(friend)('POST', '/api/v1/gift-codes/redeem', {
      code: `${code.slice(0, 5)}-${code.slice(5).toLowerCase()}`,
    });
    expect(redemption.status).toBe(200);
    expect(redemption.body?.['plan']).toBe('plus');
    expect(await myPlan(friend)).toBe('plus');

    const other = await createUser();
    const repeated = await actingAs(other)('POST', '/api/v1/gift-codes/redeem', { code });
    expect(repeated.status).toBe(404);

    // An unregistered account can't redeem.
    const anonymous = await createUser(false);
    const noAccount = await actingAs(anonymous)('POST', '/api/v1/gift-codes/redeem', {
      code: pass.codes[1]?.code ?? '',
    });
    expect(noAccount.status).toBe(403);

    // The owner sees who has used it.
    const after = await myPass(owner);
    expect(after?.codes.find((c) => c.code === code)?.redeemedBy?.id).toBe(friend.id);
  }, 30_000);

  it('the lifetime Tier 1: the server gets it, you see who gives it and it doesn’t move for 30 days', async () => {
    const owner = await createUser();
    const pass = await buy(owner);
    const asOwner = actingAs(owner);
    const first = (await asOwner('POST', '/api/v1/guilds', { name: 'Primero' })).body as {
      id: string;
    };
    const second = (await asOwner('POST', '/api/v1/guilds', { name: 'Segundo' })).body as {
      id: string;
    };

    const chosen = await asOwner('PUT', '/api/v1/overture/me/server', { guildId: first.id });
    expect(chosen.status).toBe(200);
    const guild = await waitUntil(
      async () => {
        const [row] = await db
          .select()
          .from(schema.guilds)
          .where(eq(schema.guilds.id, BigInt(first.id)));
        return row;
      },
      (row) => row?.tier === 1,
    );
    expect(guild?.tier).toBe(1);
    expect(guild?.tierExpiresAt).toBeNull();
    expect(guild?.overtureBoosterId?.toString()).toBe(owner.id);
    expect(guild?.overtureBoosterNumber).toBe(pass.number);

    // Moving it right away, no: once every 30 days.
    const tooSoon = await asOwner('PUT', '/api/v1/overture/me/server', { guildId: second.id });
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.body?.['code']).toBe(6031);

    // To a server she isn't in, neither: for someone not inside, it doesn't exist.
    const foreign = await actingAs(await createUser())('POST', '/api/v1/guilds', {
      name: 'Ajeno',
    });
    await db
      .update(schema.overturePasses)
      .set({ boostedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.overturePasses.number, pass.number));
    const outside = await asOwner('PUT', '/api/v1/overture/me/server', {
      guildId: (foreign.body as { id: string }).id,
    });
    expect(outside.status).toBe(404);

    // A server that already has a tier some other way (here, a gift from the staff), no: it
    // wouldn't add anything, and nobody's gets cancelled.
    const gifted = (await asOwner('POST', '/api/v1/guilds', { name: 'Regalado' })).body as {
      id: string;
    };
    await sql`update guilds set tier = 2 where id = ${gifted.id}`;
    const withTier = await asOwner('PUT', '/api/v1/overture/me/server', { guildId: gifted.id });
    expect(withTier.status).toBe(409);
    expect(withTier.body?.['code']).toBe(6032);

    // After the 30 days, yes: the first one loses it and the second one gains it.
    const moved = await asOwner('PUT', '/api/v1/overture/me/server', { guildId: second.id });
    expect(moved.status).toBe(200);
    const [before] = await db
      .select({ tier: schema.guilds.tier, booster: schema.guilds.overtureBoosterId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, BigInt(first.id)));
    expect(before).toEqual({ tier: 0, booster: null });
  }, 30_000);

  it('a full refund revokes everything and the number doesn’t come back', async () => {
    const eva = await createUser();
    const pass = await buy(eva);
    const friend = await createUser();
    await actingAs(friend)('POST', '/api/v1/gift-codes/redeem', {
      code: pass.codes[0]?.code,
    });
    await actingAs(eva)('PATCH', '/api/v1/users/@me/settings', { themePreset: 'overture' });

    expect(await revokePassOfPayment(pass.paymentId)).toBe(true);
    expect(await myPass(eva)).toBeNull();
    expect(await myPlan(eva)).toBe('free');
    const { body: me } = await actingAs(eva)('GET', '/api/v1/users/@me');
    expect(me?.['overture']).toBeNull();
    const { body: settings } = await actingAs(eva)('GET', '/api/v1/users/@me/settings');
    expect(settings?.['themePreset']).toBeNull();

    // What was redeemed stays; what wasn't, is voided.
    expect(await myPlan(friend)).toBe('plus');
    const other = await createUser();
    const voided = await actingAs(other)('POST', '/api/v1/gift-codes/redeem', {
      code: pass.codes[1]?.code,
    });
    expect(voided.status).toBe(404);

    // The next buyer doesn't get its number.
    const next = await buy(await createUser());
    expect(next.number).toBeGreaterThan(pass.number);
  }, 30_000);

  it('the Overture themes, only with a live pass', async () => {
    const noPass = await createUser();
    const attempt = await actingAs(noPass)('PATCH', '/api/v1/users/@me/settings', {
      themePreset: 'overture-dawn',
    });
    expect(attempt.status).toBe(404);

    const withPass = await createUser();
    await buy(withPass);
    const set = await actingAs(withPass)('PATCH', '/api/v1/users/@me/settings', {
      themePreset: 'overture-dawn',
    });
    expect(set.status).toBe(200);
  }, 30_000);

  it('the public data: no session, for the landing, and founders only if they opt in', async () => {
    const zoe = await createUser();
    const pass = await buy(zoe);
    const read = async () => {
      const response = await fetch(`${API}/api/v1/overture`, { headers: { origin: LANDING } });
      return {
        cors: response.headers.get('access-control-allow-origin'),
        credentials: response.headers.get('access-control-allow-credentials'),
        body: (await response.json()) as { founders: { number: number; name: string }[] },
      };
    };
    const before = await read();
    expect(before.cors).toBe(LANDING);
    expect(before.credentials).toBeNull();
    expect(before.body.founders.some((f) => f.number === pass.number)).toBe(false);

    await actingAs(zoe)('PATCH', '/api/v1/overture/me', { showInFounders: true });
    const after = await waitUntil(read, (r) =>
      r.body.founders.some((f) => f.number === pass.number),
    );
    expect(after.body.founders.find((f) => f.number === pass.number)?.name).toBe('Fundadora');

    // The rest of the API stays closed to the landing.
    const other = await fetch(`${API}/api/v1/beta`, { headers: { origin: LANDING } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  }, 30_000);
});

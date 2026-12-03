import { eq, schema } from '@klang/db';
import { ErrorCode, PRICES, Permission } from '@klang/shared';
import { stripeId } from '@klang/shared/stripe-testing';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { saveSubscription } from './billing.js';
import { db, sql } from './db.js';

/**
 * The Tier 2 custom invite link (docs/06), against the real API (needs the stack running). The
 * tier is written as Stripe's webhooks write it once they've read the subscription
 * (`saveSubscription`, in this process), as in `billing.test.ts`.
 *
 * What matters: that only someone who manages a server with Tier 2 sets it, that the format,
 * reserved names and taken ones are reported with their code, that joining through it is
 * joining through an invite (uses, bans, welcome), and that on losing the tier it stops working
 * without being deleted or freed, and comes back with it.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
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
    username: string;
  };
  return { cookie, ...me };
}

async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `e${suffix}`,
      displayName: 'Dueña',
      email: `e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
}

function asUser(user: User) {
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

/** A server's tier paid with Stripe, as the webhook writes it; `expired` takes it away. */
async function tierSubscription(data: {
  id: string;
  userId: string;
  product: 'tier1' | 'tier2';
  guildId: string;
  status?: 'active' | 'expired';
}): Promise<void> {
  await saveSubscription({
    provider: 'stripe',
    id: data.id,
    customerId: `cus_test_${data.userId}`,
    product: data.product,
    userId: BigInt(data.userId),
    guildId: BigInt(data.guildId),
    status: data.status ?? 'active',
    pastDueSince: null,
    currentPeriodEnd: new Date(Date.now() + 30 * DAY),
    cancelAtPeriodEnd: false,
    amount: PRICES[data.product].month,
    currency: 'eur',
    recurringInterval: 'month',
    pendingProduct: null,
    pendingInterval: null,
    pendingAppliesAt: null,
    version: new Date(),
  });
}

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  let last = await read();
  while (!ok(last) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    last = await read();
  }
  return last;
}

/** A link nobody has taken: it carries the time and something random. */
function newLink(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

interface Server {
  id: string;
  systemChannelId: string;
  memberCount: number;
  roles: { id: string; isEveryone: boolean; permissions: string }[];
}

describe('custom invite link', () => {
  // One owner per test: setting the link has its per-person limit (10 every 10 min), and
  // this way no test eats up the next one's quota.
  let ana: User;
  let asAna: ReturnType<typeof asUser>;

  beforeEach(async () => {
    ana = await createUser();
    await register(ana);
    asAna = asUser(ana);
  }, 30_000);

  async function newServer(name: string): Promise<Server> {
    return (await asAna('POST', '/api/v1/guilds', { name })).body as unknown as Server;
  }

  /** A tier paid with Stripe, and waits until the API has it. Returns the subscription id. */
  async function giveTier(guildId: string, product: 'tier1' | 'tier2'): Promise<string> {
    const id = stripeId('sub');
    await tierSubscription({ id, userId: ana.id, product, guildId });
    const wanted = product === 'tier2' ? 2 : 1;
    const tier = await waitFor(
      async () => (await asAna('GET', `/api/v1/guilds/${guildId}`)).body?.['tier'],
      (t) => t === wanted,
    );
    expect(tier).toBe(wanted);
    return id;
  }

  async function removeTier(guildId: string, id: string, product: 'tier1' | 'tier2') {
    await tierSubscription({ id, userId: ana.id, product, guildId, status: 'expired' });
    const tier = await waitFor(
      async () => (await asAna('GET', `/api/v1/guilds/${guildId}`)).body?.['tier'],
      (t) => t === 0,
    );
    expect(tier).toBe(0);
  }

  it('without Tier 2 it cannot be set: neither without a tier nor with Tier 1', async () => {
    const server = await newServer('Sin tier');
    const route = `/api/v1/guilds/${server.id}/custom-invite`;

    expect((await asAna('GET', route)).body).toEqual({ code: null, uses: 0 });
    const noTier = await asAna('PUT', route, { code: newLink('sin') });
    expect(noTier.status).toBe(403);
    expect(noTier.body?.['code']).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    await giveTier(server.id, 'tier1');
    const withOne = await asAna('PUT', route, { code: newLink('uno') });
    expect(withOne.status).toBe(403);
    expect(withOne.body?.['code']).toBe(ErrorCode.PLAN_LIMIT_REACHED);
  }, 30_000);

  it('with Tier 2 it is set, joining through it works like an invite, and it is removed', async () => {
    const server = await newServer('Con enlace');
    await giveTier(server.id, 'tier2');
    const route = `/api/v1/guilds/${server.id}/custom-invite`;
    const link = newLink('dbd');

    // It's stored in lowercase even if it arrives with uppercase and spaces.
    const set = await asAna('PUT', route, { code: `  ${link.toUpperCase()} ` });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ code: link, uses: 0 });
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 0 });

    // The preview, with and without a session, like any invite's: it doesn't speak on behalf
    // of anyone, doesn't expire nor lead to a voice channel. Case-insensitive.
    const luis = await createUser();
    const asLuis = asUser(luis);
    const preview = await asLuis('GET', `/api/v1/invites/${link.toUpperCase()}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      code: link,
      guild: { id: server.id, name: 'Con enlace', memberCount: 1 },
      inviter: null,
      expiresAt: null,
      voiceChannel: null,
    });
    const publicPreview = await fetch(`${API}/api/v1/public/invites/${link}`);
    expect(publicPreview.status).toBe(200);
    expect(await publicPreview.json()).toEqual(preview.body);

    // Luis joins: the whole server, the use counted and the welcome in its channel.
    const join = await asLuis('POST', `/api/v1/invites/${link}`);
    expect(join.status).toBe(200);
    expect(join.body?.['id']).toBe(server.id);
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 1 });
    expect((await asAna('GET', `/api/v1/guilds/${server.id}`)).body?.['memberCount']).toBe(2);
    const messages = (
      await asAna('GET', `/api/v1/channels/${server.systemChannelId}/messages?limit=50`)
    ).body as unknown as { type: string; author?: { id: string } }[];
    expect(messages.filter((m) => m.type === 'member_join').map((m) => m.author?.id)).toEqual([
      luis.id,
    ]);

    // Using it again while inside doesn't spend a use.
    expect((await asLuis('POST', `/api/v1/invites/${link}`)).status).toBe(200);
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 1 });

    // A banned user doesn't get back in through it, as through any invite.
    const eva = await createUser();
    expect((await asUser(eva)('POST', `/api/v1/invites/${link}`)).status).toBe(200);
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server.id}/bans/${eva.id}`, { reason: null })).status,
    ).toBe(204);
    const banned = await asUser(eva)('POST', `/api/v1/invites/${link}`);
    expect(banned.status).toBe(403);
    expect(banned.body?.['code']).toBe(ErrorCode.MISSING_ACCESS);
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 2 });

    // The routes of a regular invite don't touch it: it isn't revoked like one.
    expect((await asAna('DELETE', `/api/v1/invites/${link}`)).status).toBe(404);

    // It goes to the server's audit log like the rest of its settings.
    const auditLog = (await asAna('GET', `/api/v1/guilds/${server.id}/audit-logs`))
      .body as unknown as { action: string; changes: Record<string, unknown> | null }[];
    expect(auditLog.find((e) => e.changes?.['customInvite'] !== undefined)).toMatchObject({
      action: 'guild_update',
      changes: { customInvite: { before: null, after: link } },
    });

    // Changing it frees the previous one and starts counting from zero.
    const other = newLink('dbd-otro');
    expect((await asAna('PUT', route, { code: other })).body).toEqual({ code: other, uses: 0 });
    expect((await asLuis('GET', `/api/v1/invites/${link}`)).status).toBe(404);
    expect((await asLuis('GET', `/api/v1/invites/${other}`)).status).toBe(200);

    // Removing it: it no longer leads anywhere.
    expect((await asAna('DELETE', route)).status).toBe(204);
    expect((await asAna('GET', route)).body).toEqual({ code: null, uses: 0 });
    expect((await asLuis('GET', `/api/v1/invites/${other}`)).status).toBe(404);
    expect((await fetch(`${API}/api/v1/public/invites/${other}`)).status).toBe(404);
  }, 60_000);

  it('reports the format, reserved and taken, each with its code', async () => {
    const server = await newServer('Exigente');
    await giveTier(server.id, 'tier2');
    const route = `/api/v1/guilds/${server.id}/custom-invite`;

    for (const code of ['ab', 'dbd--es', '-dbd', 'dbd es', 'dbd_es', 'x'.repeat(33)]) {
      const bad = await asAna('PUT', route, { code });
      expect(bad.status, code).toBe(400);
      expect(bad.body?.['code'], code).toBe(ErrorCode.INVALID_BODY);
    }

    for (const [code, reason] of [
      ['klang', 'reservado'],
      ['soporte-klang', 'reservado'],
      ['admin', 'reservado'],
      ['discord', 'reservado'],
      ['ab3k9xyz', 'comoGenerado'],
    ] as const) {
      const reserved = await asAna('PUT', route, { code });
      expect(reserved.status, code).toBe(400);
      expect(reserved.body?.['code'], code).toBe(ErrorCode.CUSTOM_INVITE_RESERVED);
      expect(reserved.body?.['details'], code).toMatchObject({ reason });
    }

    // Another server has it: taken, case-insensitive.
    const neighbour = await newServer('Vecino');
    await giveTier(neighbour.id, 'tier2');
    const link = newLink('ocupado');
    expect(
      (await asAna('PUT', `/api/v1/guilds/${neighbour.id}/custom-invite`, { code: link })).status,
    ).toBe(200);
    const taken = await asAna('PUT', route, { code: link.toUpperCase() });
    expect(taken.status).toBe(409);
    expect(taken.body?.['code']).toBe(ErrorCode.CUSTOM_INVITE_TAKEN);
    // Setting the one you already have isn't "taken".
    expect(
      (await asAna('PUT', `/api/v1/guilds/${neighbour.id}/custom-invite`, { code: link })).status,
    ).toBe(200);
    expect((await asAna('GET', route)).body).toEqual({ code: null, uses: 0 });
  }, 60_000);

  it('only whoever manages the server touches it; reading and sending it require being able to invite', async () => {
    const server = await newServer('Con dueña');
    await giveTier(server.id, 'tier2');
    const route = `/api/v1/guilds/${server.id}/custom-invite`;
    // The `ñ` isn't valid: the format is only a-z.
    expect((await asAna('PUT', route, { code: newLink('peña') })).status).toBe(400);
    const good = newLink('pena');
    expect((await asAna('PUT', route, { code: good })).status).toBe(200);

    const luis = await createUser();
    const asLuis = asUser(luis);
    expect((await asLuis('POST', `/api/v1/invites/${good}`)).status).toBe(200);

    // Luis is inside, without MANAGE_GUILD but with CREATE_INVITE: he reads it (the invite
    // dialog offers it), but neither changes nor removes it.
    expect((await asLuis('GET', route)).body).toEqual({ code: good, uses: 1 });
    for (const [method, body] of [
      ['PUT', { code: newLink('robo') }],
      ['DELETE', undefined],
    ] as const) {
      const without = await asLuis(method, route, body);
      expect(without.status, method).toBe(403);
      expect(without.body?.['code'], method).toBe(ErrorCode.MISSING_PERMISSIONS);
    }
    // Whoever isn't inside, neither (nor knows the server exists).
    const outside = await asUser(await createUser())('GET', route);
    expect(outside.status).toBe(404);
    expect((await asAna('GET', route)).body).toEqual({ code: good, uses: 1 });

    // Luis sends it by DM (to Ana, with whom he shares a server): the message carries the
    // usual link, with the custom code.
    const sent = await asLuis('POST', `/api/v1/invites/${good}/messages`, { userId: ana.id });
    expect(sent.status).toBe(201);
    expect((sent.body?.['message'] as { content: string }).content).toBe(`${WEB}/invite/${good}`);

    // Without CREATE_INVITE in the server, Luis doesn't hand it out.
    const everyone = server.roles.find((r) => r.isEveryone);
    const permissions = BigInt(everyone?.permissions ?? '0');
    expect(
      (
        await asAna('PATCH', `/api/v1/guilds/${server.id}/roles/${everyone?.id ?? ''}`, {
          permissions: (permissions & ~Permission.CREATE_INVITE).toString(),
        })
      ).status,
    ).toBe(200);
    expect(
      (await asLuis('POST', `/api/v1/invites/${good}/messages`, { userId: ana.id })).status,
    ).toBe(403);
    // Nor reads it.
    const cannotRead = await asLuis('GET', route);
    expect(cannotRead.status).toBe(403);
    expect(cannotRead.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
  }, 60_000);

  it('shows up in "Most used invites" as one more row, with its joins', async () => {
    const server = await newServer('Con estadísticas');
    const tierSubscription = await giveTier(server.id, 'tier2');
    const link = newLink('stats');
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server.id}/custom-invite`, { code: link })).status,
    ).toBe(200);
    // A normal invite with one use and the link with two: the link goes first.
    const normal = String(
      (await asAna('POST', `/api/v1/channels/${server.systemChannelId}/invites`, {})).body?.[
        'code'
      ],
    );
    expect((await asUser(await createUser())('POST', `/api/v1/invites/${normal}`)).status).toBe(
      200,
    );
    for (let i = 0; i < 2; i++) {
      expect((await asUser(await createUser())('POST', `/api/v1/invites/${link}`)).status).toBe(
        200,
      );
    }

    const widget = {
      id: `w${Math.random().toString(36).slice(2, 10)}`,
      metric: 'top_invites',
      type: 'list',
      groupBy: 'none',
      breakdown: null,
      filters: {},
      limit: 5,
      range: null,
    };
    // The result is cached for a minute (docs/02, stats): each query asks for a
    // different limit so it doesn't come from the cache.
    const query = async (limit: number) => {
      const r = await asAna('POST', `/api/v1/guilds/${server.id}/stats/query`, {
        widgets: [{ ...widget, limit }],
        range: { preset: '7d' },
        compare: false,
        tz: 'Europe/Madrid',
      });
      expect(r.status).toBe(200);
      const results = r.body?.['results'] as Record<string, { result: { items: unknown[] } }>;
      return Object.values(results)[0]?.result.items ?? [];
    };
    expect(await query(5)).toEqual([
      {
        code: link,
        uses: 2,
        maxUses: null,
        inviter: null,
        channel: null,
        expiresAt: null,
        custom: true,
      },
      expect.objectContaining({ code: normal, uses: 1 }) as unknown,
    ]);

    // Without Tier 2 it doesn't work, and doesn't show up: like an expired invite.
    await removeTier(server.id, tierSubscription, 'tier2');
    expect((await query(4)).map((i) => (i as { code: string }).code)).toEqual([normal]);
  }, 60_000);

  it('on losing Tier 2 it stops working, is not freed, and comes back with the tier', async () => {
    const server = await newServer('Baja de tier');
    const tierSubscription = await giveTier(server.id, 'tier2');
    const route = `/api/v1/guilds/${server.id}/custom-invite`;
    const link = newLink('vuelve');
    expect((await asAna('PUT', route, { code: link })).status).toBe(200);

    await removeTier(server.id, tierSubscription, 'tier2');

    // Stored, but it answers like an unknown invite.
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 0 });
    const luis = await createUser();
    const asLuis = asUser(luis);
    const preview = await asLuis('GET', `/api/v1/invites/${link}`);
    expect(preview.status).toBe(404);
    expect(preview.body?.['code']).toBe(ErrorCode.UNKNOWN_INVITE);
    expect((await fetch(`${API}/api/v1/public/invites/${link}`)).status).toBe(404);
    expect((await asLuis('POST', `/api/v1/invites/${link}`)).status).toBe(404);

    // Without a tier it can't be changed, but nobody else can take it while it stays stored.
    expect((await asAna('PUT', route, { code: newLink('otro') })).status).toBe(403);
    const other = await newServer('Oportunista');
    const otherTier = await giveTier(other.id, 'tier2');
    const theft = await asAna('PUT', `/api/v1/guilds/${other.id}/custom-invite`, { code: link });
    expect(theft.status).toBe(409);
    expect(theft.body?.['code']).toBe(ErrorCode.CUSTOM_INVITE_TAKEN);

    // With Tier 2 back, it works as before, without setting it again.
    await giveTier(server.id, 'tier2');
    expect((await asLuis('GET', `/api/v1/invites/${link}`)).status).toBe(200);
    expect((await asLuis('POST', `/api/v1/invites/${link}`)).status).toBe(200);
    expect((await asAna('GET', route)).body).toEqual({ code: link, uses: 1 });

    // And removing it is always possible, also without a tier.
    const theirs = newLink('suyo');
    const otherRoute = `/api/v1/guilds/${other.id}/custom-invite`;
    expect((await asAna('PUT', otherRoute, { code: theirs })).status).toBe(200);
    await removeTier(other.id, otherTier, 'tier2');
    expect((await asAna('DELETE', otherRoute)).status).toBe(204);
    expect((await asAna('GET', otherRoute)).body).toEqual({ code: null, uses: 0 });
  }, 90_000);

  it('AutoMod counts it as the server’s own, and another server’s as foreign', async () => {
    const server = await newServer('Con AutoMod');
    const neighbour = await newServer('Vecino');
    await giveTier(server.id, 'tier2');
    await giveTier(neighbour.id, 'tier2');
    const own = newLink('propio');
    const foreign = newLink('ajeno');
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server.id}/custom-invite`, { code: own })).status,
    ).toBe(200);
    expect(
      (await asAna('PUT', `/api/v1/guilds/${neighbour.id}/custom-invite`, { code: foreign }))
        .status,
    ).toBe(200);
    const rule = await asAna('POST', `/api/v1/guilds/${server.id}/automod/rules`, {
      name: 'Invitaciones',
      type: 'invites',
      config: {},
      actions: [{ type: 'block' }],
    });
    expect(rule.status).toBe(201);

    // Luis (the owner doesn't go through AutoMod) pastes one and the other, his own in uppercase.
    const asLuis = asUser(await createUser());
    expect((await asLuis('POST', `/api/v1/invites/${own}`)).status).toBe(200);
    const channel = `/api/v1/channels/${server.systemChannelId}/messages`;
    const withOwn = await asLuis('POST', channel, {
      content: `venid: ${WEB}/invite/${own.toUpperCase()}`,
    });
    expect(withOwn.status).toBe(201);
    const withForeign = await asLuis('POST', channel, { content: `${WEB}/invite/${foreign}` });
    expect(withForeign.status).toBe(403);
    expect(withForeign.body?.['code']).toBe(ErrorCode.AUTOMOD_BLOCKED);
  }, 60_000);
});

describe('a reserved link given by the staff', () => {
  afterAll(async () => {
    await sql.end();
  });

  it('works like any other, even though nobody can take it from the app', async () => {
    const ana = await createUser();
    await register(ana);
    const asAna = asUser(ana);
    const server = (await asAna('POST', '/api/v1/guilds', { name: 'Oficial' }))
      .body as unknown as Server;
    await tierSubscription({
      id: stripeId('sub'),
      userId: ana.id,
      product: 'tier2',
      guildId: server.id,
    });
    await waitFor(
      async () => (await asAna('GET', `/api/v1/guilds/${server.id}`)).body?.['tier'],
      (t) => t === 2,
    );

    // It contains `klang`: reserved. From the app, no.
    const link = newLink('klang');
    const attempt = await asAna('PUT', `/api/v1/guilds/${server.id}/custom-invite`, {
      code: link,
    });
    expect(attempt.status).toBe(400);
    expect(attempt.body?.['code']).toBe(ErrorCode.CUSTOM_INVITE_RESERVED);

    // The staff gives it directly in the database (like `klang` to the official server).
    await db
      .update(schema.guilds)
      .set({ customInviteCode: link })
      .where(eq(schema.guilds.id, BigInt(server.id)));
    try {
      const publicPreview = await fetch(`${API}/api/v1/public/invites/${link.toUpperCase()}`);
      expect(publicPreview.status).toBe(200);
      expect(((await publicPreview.json()) as { guild: { id: string } }).guild.id).toBe(server.id);
    } finally {
      await db
        .update(schema.guilds)
        .set({ customInviteCode: null })
        .where(eq(schema.guilds.id, BigInt(server.id)));
    }
  }, 30_000);
});

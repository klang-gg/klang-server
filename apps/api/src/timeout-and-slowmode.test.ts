import { ErrorCode, Permission, generate } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Slowmode (docs/02) and timeout (docs/04, timeouts), against the real API.
 *
 * Needs the infrastructure and the API running (the one in `.env`). Here a 429 **is** what's
 * being tested, so requests aren't retried when they get one.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
  readonly headers: Headers;
}

async function createUser(registered = false): Promise<User> {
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
  if (registered) {
    const username = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username,
        displayName: 'Moderadora',
        email: `${username}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok)
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

function asUser(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      headers: response.headers,
    };
  };
}

interface Server {
  id: string;
  channels: { id: string; name: string; type: string }[];
  roles: { id: string; isEveryone: boolean }[];
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A server of Ana's with Luis inside, and what's needed to move around it. */
async function setUp() {
  const ana = await createUser(true);
  const luis = await createUser();
  const asAna = asUser(ana);
  const asLuis = asUser(luis);
  const server = (await asAna('POST', '/api/v1/guilds', { name: 'Moderación' }))
    .body as unknown as Server;
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const voice = String(
    (
      await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
        type: 'voice',
        name: 'Voz',
      })
    ).body?.['id'],
  );
  const code = String(
    (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
  );
  expect((await asLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);
  return { ana, luis, asAna, asLuis, server, general, voice, code };
}

describe('slowmode', () => {
  let m: Awaited<ReturnType<typeof setUp>>;

  beforeAll(async () => {
    m = await setUp();
    const set = await m.asAna('PATCH', `/api/v1/channels/${m.general}`, {
      rateLimitPerUser: 10,
    });
    expect(set.status).toBeLessThan(300);
  }, 30_000);

  const write = (as: ReturnType<typeof asUser>, extra: Record<string, unknown> = {}) =>
    as('POST', `/api/v1/channels/${m.general}/messages`, { content: 'hola', ...extra });

  it('the second message is rejected with 6009 and the time left', async () => {
    expect((await write(m.asLuis)).status).toBe(201);

    const second = await write(m.asLuis);
    expect(second.status).toBe(429);
    expect(second.body?.['code']).toBe(ErrorCode.SLOWMODE_ACTIVE);
    const remaining = (second.body?.['details'] as { retryAfterSeconds: number }).retryAfterSeconds;
    expect(remaining).toBeGreaterThanOrEqual(1);
    expect(remaining).toBeLessThanOrEqual(10);
    expect(second.headers.get('retry-after')).toBe(String(remaining));
  });

  it('the server view carries the channel’s slowmode', async () => {
    const view = (await m.asLuis('GET', `/api/v1/guilds/${m.server.id}`)).body as unknown as {
      channels: { id: string; rateLimitPerUser?: number }[];
    };
    expect(view.channels.find((c) => c.id === m.general)?.rateLimitPerUser).toBe(10);
  });

  it('the owner does not wait, and neither does whoever manages messages', async () => {
    expect((await write(m.asAna)).status).toBe(201);
    expect((await write(m.asAna)).status).toBe(201);

    const marta = await createUser();
    const asMarta = asUser(marta);
    expect((await asMarta('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
    const role = String(
      (
        await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, {
          name: 'Gestiona',
          permissions: Permission.MANAGE_MESSAGES.toString(),
        })
      ).body?.['id'],
    );
    expect(
      (await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/members/${marta.id}/roles/${role}`))
        .status,
    ).toBe(204);
    expect((await write(asMarta)).status).toBe(201);
    expect((await write(asMarta)).status).toBe(201);
  }, 30_000);

  it('a message that never gets sent does not spend the turn', async () => {
    const pepa = await createUser();
    const asPepa = asUser(pepa);
    expect((await asPepa('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);

    // Replying to a message that doesn't exist: 404 after going through slowmode.
    const failed = await write(asPepa, { replyToId: generate().toString() });
    expect(failed.status).toBe(404);
    expect((await write(asPepa)).status).toBe(201);
    expect((await write(asPepa)).status).toBe(429);
  }, 30_000);

  it('when turned off you can write straight away', async () => {
    expect(
      (await m.asAna('PATCH', `/api/v1/channels/${m.general}`, { rateLimitPerUser: 0 })).status,
    ).toBeLessThan(300);
    // Without waiting for the previous key: with slowmode off it isn't even checked.
    expect((await write(m.asLuis)).status).toBe(201);
    expect((await write(m.asLuis)).status).toBe(201);
  });

  it('out-of-range values are not accepted', async () => {
    const bad = await m.asAna('PATCH', `/api/v1/channels/${m.general}`, {
      rateLimitPerUser: 21_601,
    });
    expect(bad.status).toBe(400);
  });
});

describe('timeout', () => {
  let m: Awaited<ReturnType<typeof setUp>>;
  let marta: User;
  let asMarta: ReturnType<typeof asUser>;
  let modsRole: string;

  const timeout = (as: ReturnType<typeof asUser>, userId: string, seconds = 60) =>
    as('PUT', `/api/v1/guilds/${m.server.id}/members/${userId}/timeout`, { seconds });
  const removeTimeout = (as: ReturnType<typeof asUser>, userId: string) =>
    as('DELETE', `/api/v1/guilds/${m.server.id}/members/${userId}/timeout`);
  const write = () =>
    m.asLuis('POST', `/api/v1/channels/${m.general}/messages`, { content: 'hola' });

  beforeAll(async () => {
    m = await setUp();
    marta = await createUser();
    asMarta = asUser(marta);
    expect((await asMarta('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
    modsRole = String(
      (
        await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, {
          name: 'Mods',
          permissions: Permission.MODERATE_MEMBERS.toString(),
        })
      ).body?.['id'],
    );
    expect(
      (await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/members/${marta.id}/roles/${modsRole}`))
        .status,
    ).toBe(204);
  }, 30_000);

  it('a timed-out member reads but does not write, react, invite or join voice', async () => {
    const sent = await write();
    expect(sent.status).toBe(201);
    const message = String(sent.body?.['id']);

    const set = await timeout(asMarta, m.luis.id, 300);
    expect(set.status).toBe(200);
    const until = Date.parse(String(set.body?.['communicationDisabledUntil']));
    expect(until).toBeGreaterThan(Date.now() + 290_000);
    expect(until).toBeLessThan(Date.now() + 310_000);

    const denied = await write();
    expect(denied.status).toBe(403);
    expect(denied.body?.['code']).toBe(ErrorCode.MEMBER_TIMED_OUT);
    expect((denied.body?.['details'] as { until: string }).until).toBe(
      new Date(until).toISOString(),
    );

    const reaction = `/api/v1/channels/${m.general}/messages/${message}/reactions/${encodeURIComponent('👍')}/@me`;
    expect((await m.asLuis('PUT', reaction)).body?.['code']).toBe(ErrorCode.MEMBER_TIMED_OUT);
    expect((await m.asLuis('POST', `/api/v1/channels/${m.general}/invites`, {})).status).toBe(403);
    expect((await m.asLuis('POST', `/api/v1/channels/${m.general}/typing`)).status).toBe(403);
    const voice = await m.asLuis('POST', `/api/v1/channels/${m.voice}/voice`, { e2ee: true });
    expect(voice.status).toBe(403);
    expect(voice.body?.['code']).toBe(ErrorCode.MEMBER_TIMED_OUT);

    // Reading, yes. And their server view already comes trimmed, with until when.
    expect((await m.asLuis('GET', `/api/v1/channels/${m.general}/messages`)).status).toBe(200);
    const view = (await m.asLuis('GET', `/api/v1/guilds/${m.server.id}`)).body as unknown as {
      permissions: string;
      me: { communicationDisabledUntil: string | null };
    };
    expect(view.permissions).toBe(Permission.VIEW_CHANNEL.toString());
    expect(view.me.communicationDisabledUntil).toBe(new Date(until).toISOString());
  }, 30_000);

  it('it stays in the audit log', async () => {
    const auditLog = await m.asAna('GET', `/api/v1/guilds/${m.server.id}/audit-logs`);
    expect(auditLog.status).toBe(200);
    const entries = auditLog.body as unknown as {
      action: string;
      targetId: string;
      changes: { until: { before: string | null; after: string | null } };
    }[];
    const theirs = entries.find((e) => e.action === 'member_timeout' && e.targetId === m.luis.id);
    expect(theirs?.changes.until.before).toBeNull();
    expect(theirs?.changes.until.after).toEqual(expect.any(String));
  });

  it('removing it early gives the permissions back at once', async () => {
    expect((await removeTimeout(asMarta, m.luis.id)).status).toBe(204);
    expect((await write()).status).toBe(201);
  });

  it('it expires by itself, without anyone removing it', async () => {
    expect((await timeout(asMarta, m.luis.id, 2)).status).toBe(200);
    expect((await write()).status).toBe(403);
    await wait(2_300);
    expect((await write()).status).toBe(201);
  }, 15_000);

  it('hierarchy: not the owner, not oneself, not someone tied, not an administrator', async () => {
    expect((await timeout(asMarta, m.ana.id)).status).toBe(403);
    expect((await timeout(asMarta, marta.id)).status).toBe(403);
    // The owner can with Marta, who does have a role.
    expect((await timeout(m.asAna, marta.id, 1)).status).toBe(200);
    await wait(1_200);

    const pablo = await createUser();
    expect((await asUser(pablo)('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
    await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/members/${pablo.id}/roles/${modsRole}`);
    expect((await timeout(asMarta, pablo.id)).status).toBe(403);

    const admin = String(
      (
        await m.asAna('POST', `/api/v1/guilds/${m.server.id}/roles`, {
          name: 'Admin',
          permissions: Permission.ADMINISTRATOR.toString(),
        })
      ).body?.['id'],
    );
    const eva = await createUser();
    expect((await asUser(eva)('POST', `/api/v1/invites/${m.code}`)).status).toBe(200);
    await m.asAna('PUT', `/api/v1/guilds/${m.server.id}/members/${eva.id}/roles/${admin}`);
    expect((await timeout(m.asAna, eva.id)).status).toBe(403);
  }, 30_000);

  it('without MODERATE_MEMBERS there is no timeout, and a timed-out member does not time out others', async () => {
    const without = await timeout(m.asLuis, marta.id);
    expect(without.status).toBe(403);
    expect(without.body?.['code']).toBe(ErrorCode.MISSING_PERMISSIONS);

    expect((await timeout(m.asAna, marta.id, 60)).status).toBe(200);
    const timedOut = await timeout(asMarta, m.luis.id);
    expect(timedOut.status).toBe(403);
    expect(timedOut.body?.['code']).toBe(ErrorCode.MEMBER_TIMED_OUT);
    expect((await removeTimeout(m.asAna, marta.id)).status).toBe(204);
  });

  it('validates the body and whoever is not inside', async () => {
    expect((await timeout(asMarta, m.luis.id, 0)).status).toBe(400);
    expect((await timeout(asMarta, m.luis.id, 28 * 86_400 + 1)).status).toBe(400);
    const outsider = await createUser();
    expect((await timeout(asMarta, outsider.id)).status).toBe(404);
  });
});

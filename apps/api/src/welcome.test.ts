import { WELCOME_PHRASE_COUNT } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Welcome messages (docs/02, welcome messages), against the real API (the stack
 * must be running): joining through an invite posts one in the welcome channel if the
 * server has it on, and nothing if it is off or has no channel.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = process.env['WEB_ORIGIN'] ?? 'http://localhost:5173';
const ORIGIN = { origin: WEB, 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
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
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `b${suffix}`,
        displayName: 'Anfitriona',
        email: `b${suffix}@ejemplo.com`,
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
      body: text === '' ? null : (JSON.parse(text) as unknown),
    };
  };
}

interface Message {
  readonly type: string;
  readonly author: { id: string } | null;
  readonly welcome?: number | null;
}

describe('welcome messages', () => {
  let ana: User;
  let asAna: ReturnType<typeof actingAs>;

  beforeAll(async () => {
    ana = await createUser(true);
    asAna = actingAs(ana);
  }, 30_000);

  async function serverWithInvite() {
    const created = await asAna('POST', '/api/v1/guilds', { name: 'Bienvenidas' });
    const server = created.body as {
      id: string;
      systemChannelId: string;
      welcomeMessages: boolean;
    };
    const invite = await asAna('POST', `/api/v1/channels/${server.systemChannelId}/invites`, {});
    return { server, code: (invite.body as { code: string }).code };
  }

  const welcomesIn = async (channel: string) =>
    (
      (await asAna('GET', `/api/v1/channels/${channel}/messages?limit=50`)).body as Message[]
    ).filter((m) => m.type === 'member_join');

  it('a new server welcomes people in its channel, with a phrase from the set', async () => {
    const { server, code } = await serverWithInvite();
    expect(server.welcomeMessages).toBe(true);
    const luis = await createUser();
    expect((await actingAs(luis)('POST', `/api/v1/invites/${code}`)).status).toBe(200);

    const welcomes = await welcomesIn(server.systemChannelId);
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0]?.author?.id).toBe(luis.id);
    expect(welcomes[0]?.welcome).toBeGreaterThanOrEqual(0);
    expect(welcomes[0]?.welcome).toBeLessThan(WELCOME_PHRASE_COUNT);

    // Using the invite again while already inside is not joining again.
    await actingAs(luis)('POST', `/api/v1/invites/${code}`);
    expect(await welcomesIn(server.systemChannelId)).toHaveLength(1);
  }, 30_000);

  it('turned off, or without a welcome channel, nothing is posted', async () => {
    const { server, code } = await serverWithInvite();
    const turnOff = await asAna('PATCH', `/api/v1/guilds/${server.id}`, {
      welcomeMessages: false,
    });
    expect(turnOff.status).toBe(200);
    expect((turnOff.body as { welcomeMessages: boolean }).welcomeMessages).toBe(false);
    await actingAs(await createUser())('POST', `/api/v1/invites/${code}`);
    expect(await welcomesIn(server.systemChannelId)).toHaveLength(0);

    // On but without a channel: nothing either (and joining doesn't fail).
    await asAna('PATCH', `/api/v1/guilds/${server.id}`, {
      welcomeMessages: true,
      systemChannelId: null,
    });
    const eva = await createUser();
    expect((await actingAs(eva)('POST', `/api/v1/invites/${code}`)).status).toBe(200);
    expect(await welcomesIn(server.systemChannelId)).toHaveLength(0);
  }, 30_000);

  it('only whoever manages the server turns it on or off', async () => {
    const { server, code } = await serverWithInvite();
    const luis = await createUser();
    await actingAs(luis)('POST', `/api/v1/invites/${code}`);
    const attempt = await actingAs(luis)('PATCH', `/api/v1/guilds/${server.id}`, {
      welcomeMessages: false,
    });
    expect(attempt.status).toBe(403);
  }, 30_000);
});

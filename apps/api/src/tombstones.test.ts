import { describe, expect, it } from 'vitest';

/**
 * Removing a tombstone (a deleted message) from the history: only someone who manages
 * messages, and then it disappears for everyone. Against the real API (the one in `.env`).
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

interface User {
  readonly cookie: string;
}

async function createUser(registered: boolean): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const claim = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie },
      body: JSON.stringify({
        username: `l${suffix}`,
        displayName: 'Lápida',
        email: `l${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    expect(claim.ok).toBe(true);
  }
  return { cookie };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

describe('removing tombstones', () => {
  it('deleting leaves a tombstone; removing it needs MANAGE_MESSAGES, and then it is gone', async () => {
    const ana = await createUser(true);
    const luis = await createUser(false);
    const byAna = as(ana);
    const byLuis = as(luis);

    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Lápidas' })).body as {
      channels: { id: string; type: string }[];
    };
    const channel = guild.channels.find((c) => c.type === 'text')?.id ?? '';
    const invite = (await byAna('POST', `/api/v1/channels/${channel}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);

    const sent = await byLuis('POST', `/api/v1/channels/${channel}/messages`, {
      content: 'para borrar',
    });
    expect(sent.status).toBe(201);
    const id = (sent.body as { id: string }).id;

    const history = async () =>
      (
        (await byAna('GET', `/api/v1/channels/${channel}/messages?limit=50`)).body as {
          id: string;
          deletedAt: string | null;
        }[]
      ).find((m) => m.id === id);

    // Luis deletes his own: the tombstone stays.
    expect((await byLuis('DELETE', `/api/v1/channels/${channel}/messages/${id}`)).status).toBe(204);
    expect((await history())?.deletedAt).not.toBeNull();

    // Removing the tombstone is not up to the author.
    expect((await byLuis('DELETE', `/api/v1/channels/${channel}/messages/${id}`)).status).toBe(403);
    expect(await history()).toBeDefined();

    // Ana, the owner, can: and it no longer shows in the history.
    expect((await byAna('DELETE', `/api/v1/channels/${channel}/messages/${id}`)).status).toBe(204);
    expect(await history()).toBeUndefined();

    // Once removed, there is nothing left to remove.
    expect((await byAna('DELETE', `/api/v1/channels/${channel}/messages/${id}`)).status).toBe(404);
  });
});

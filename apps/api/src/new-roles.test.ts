import { Permission } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Where a role is born and who can move it (servers.ts, `createRole`; docs/02, roles).
 *
 * A new role is born at the bottom, just above @everyone, and the rest move up one, as in
 * Discord. It used to be born at the very top: someone managing roles without being the
 * owner created one they could no longer touch, and after deleting one the new one tied
 * with another. Needs the API running, like servers.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = { origin: 'http://localhost:5173', 'content-type': 'application/json' };

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Role {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly isEveryone: boolean;
}

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({
      username: `r${suffix}`,
      displayName: 'Persona',
      email: `r${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

function as(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response
  return async <T = Record<string, unknown>>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

describe('new roles', () => {
  let byAna: ReturnType<typeof as>;
  let byBea: ReturnType<typeof as>;
  let bea: User;
  let guild: string;

  const roles = async (): Promise<Role[]> =>
    (await byAna<Role[]>('GET', `/api/v1/guilds/${guild}/roles`)).body
      .filter((r) => !r.isEveryone)
      .sort((a, b) => b.position - a.position);

  beforeAll(async () => {
    const ana = await createUser();
    bea = await createUser();
    byAna = as(ana);
    byBea = as(bea);
    guild = (
      await byAna<{ id: string; channels: { id: string }[] }>('POST', '/api/v1/guilds', {
        name: 'Roles nuevos',
      })
    ).body.id;
    const channel = (await byAna<{ channels: { id: string }[] }>('GET', `/api/v1/guilds/${guild}`))
      .body.channels[0]?.id;
    const { code } = (
      await byAna<{ code: string }>('POST', `/api/v1/channels/${channel ?? ''}/invites`, {})
    ).body;
    await byBea('POST', `/api/v1/invites/${code}`);
  }, 30_000);

  it('are born at the bottom, above @everyone, and the rest move up one', async () => {
    for (const name of ['Primero', 'Segundo', 'Tercero']) {
      expect((await byAna('POST', `/api/v1/guilds/${guild}/roles`, { name })).status).toBe(201);
    }
    const list = await roles();
    expect(list.map((r) => r.name)).toEqual(['Primero', 'Segundo', 'Tercero']);
    expect(list.map((r) => r.position)).toEqual([3, 2, 1]);
  });

  it('after deleting one, the next one does not tie with anyone', async () => {
    const second = (await roles()).find((r) => r.name === 'Segundo');
    await byAna('DELETE', `/api/v1/guilds/${guild}/roles/${second?.id ?? ''}`);
    await byAna('POST', `/api/v1/guilds/${guild}/roles`, { name: 'Cuarto' });
    const positions = (await roles()).map((r) => r.position);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('someone managing roles without being the owner can edit and move the one they create', async () => {
    // Bea, with a role that grants MANAGE_ROLES, at the very top of what there is.
    const managers = (
      await byAna<Role>('POST', `/api/v1/guilds/${guild}/roles`, {
        name: 'Gestión',
        permissions: Permission.MANAGE_ROLES.toString(),
      })
    ).body;
    const list = await roles();
    const items = [managers, ...list.filter((r) => r.id !== managers.id)].map((r, i, all) => ({
      id: r.id,
      position: all.length - i,
    }));
    expect((await byAna('PATCH', `/api/v1/guilds/${guild}/roles`, { items })).status).toBe(204);
    await byAna('PUT', `/api/v1/guilds/${guild}/members/${bea.id}/roles/${managers.id}`);

    const hers = await byBea<Role>('POST', `/api/v1/guilds/${guild}/roles`, { name: 'De Bea' });
    expect(hers.status).toBe(201);
    expect(hers.body.position).toBe(1);
    const edited = await byBea('PATCH', `/api/v1/guilds/${guild}/roles/${hers.body.id}`, {
      name: 'De Bea, editado',
    });
    expect(edited.status).toBe(200);

    // She moves it above another one she can also touch: it stays there.
    const belowManagers = (await roles()).filter((r) => r.id !== managers.id);
    const top = belowManagers[0];
    if (!top) throw new Error('No roles below Gestión.');
    const move = await byBea('PATCH', `/api/v1/guilds/${guild}/roles`, {
      items: [
        { id: hers.body.id, position: top.position },
        { id: top.id, position: 1 },
      ],
    });
    expect(move.status).toBe(204);
    expect((await roles()).find((r) => r.id !== managers.id)?.id).toBe(hers.body.id);

    // Above her own, no.
    const sneakIn = await byBea('PATCH', `/api/v1/guilds/${guild}/roles`, {
      items: [{ id: hers.body.id, position: managers.position + 10 }],
    });
    expect(sneakIn.status).toBe(403);
  }, 30_000);
});

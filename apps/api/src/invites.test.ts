import { ErrorCode, Permission } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Templates when creating a server, the view of an invite and sending it to a friend,
 * against the real API (like `servers.test.ts`: the stack has to be running).
 *
 * What matters is what gets **refused**: sending invites without being able to create them,
 * to someone who doesn't let you DM them or to a server channel, and the view not telling
 * too much.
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
      username: `t${suffix}`,
      displayName: 'Probadora',
      email: `t${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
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

interface Guild {
  id: string;
  channels: { id: string; name: string; type: string; parentId: string | null }[];
  roles: { id: string; isEveryone: boolean }[];
  systemChannelId: string | null;
}

describe('invites', () => {
  let ana: User;
  let luis: User;
  let eva: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  let byEva: ReturnType<typeof as>;

  beforeAll(async () => {
    ana = await createUser();
    await register(ana);
    luis = await createUser();
    eva = await createUser();
    byAna = as(ana);
    byLuis = as(luis);
    byEva = as(eva);

    // Ana and Luis are friends; Eva is nobody's.
    const luisUsername = (await byLuis('GET', '/api/v1/users/@me')).body?.['username'];
    await byAna('POST', '/api/v1/users/@me/relationships', { username: luisUsername });
    await byLuis('PUT', `/api/v1/users/@me/relationships/${ana.id}`, { type: 'friend' });
  }, 30_000);

  it('a template only changes the channels the server is born with', async () => {
    const created = await byAna('POST', '/api/v1/guilds', {
      name: 'Clase',
      template: 'study',
      locale: 'es',
    });
    expect(created.status).toBe(201);
    const guild = created.body as unknown as Guild;

    const categories = guild.channels.filter((c) => c.type === 'category').map((c) => c.name);
    expect(categories).toEqual(['Texto', 'Voz']);
    const text = guild.channels.filter((c) => c.type === 'text').map((c) => c.name);
    expect(text).toEqual(['general', 'apuntes', 'dudas']);
    expect(guild.channels.filter((c) => c.type === 'voice')).toHaveLength(2);

    // Everything hangs from its category, and you land on the first text one.
    expect(guild.channels.filter((c) => c.type !== 'category').every((c) => c.parentId)).toBe(true);
    expect(guild.systemChannelId).toBe(guild.channels.find((c) => c.name === 'general')?.id);

    // A template that doesn't exist is not accepted.
    const bad = await byAna('POST', '/api/v1/guilds', { name: 'Mala', template: 'otra' });
    expect(bad.status).toBe(400);
  }, 30_000);

  it('the view shows just enough, and sending it requires being able to invite, being friends and a DM', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'La peña' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const everyone = guild.roles.find((r) => r.isEveryone)?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );

    // The view, for someone not inside: name, icon, banner (without a tier, none),
    // how many there are and who invites (their name and avatar). No channels, roles or ids.
    const view = await byEva('GET', `/api/v1/invites/${code}`);
    expect(view.status).toBe(200);
    const viewGuild = view.body?.['guild'] as Record<string, unknown>;
    expect(Object.keys(viewGuild).sort()).toEqual(
      ['bannerUrl', 'iconUrl', 'id', 'memberCount', 'name', 'onlineCount'].sort(),
    );
    expect(viewGuild['bannerUrl']).toBeNull();
    expect(viewGuild['memberCount']).toBe(1);
    expect(view.body?.['inviter']).toEqual({ displayName: 'Probadora', avatarUrl: null });

    // Without a session, the same (the page for someone without an account and the link
    // preview in other apps), and without letting the browser cache it.
    const publicView = await fetch(`${API}/api/v1/public/invites/${code}`);
    expect(publicView.status).toBe(200);
    expect(publicView.headers.get('cache-control')).toBe('no-store');
    expect(await publicView.json()).toEqual(view.body);
    // A code with a weird shape isn't even looked up.
    expect((await fetch(`${API}/api/v1/public/invites/a%20b`)).status).toBe(400);
    expect((await fetch(`${API}/api/v1/public/invites/noexiste1`)).status).toBe(404);

    // Ana sends it to Luis, her friend: the DM opens and the link arrives.
    const sent = await byAna('POST', `/api/v1/invites/${code}/messages`, { userId: luis.id });
    expect(sent.status).toBe(201);
    const message = sent.body?.['message'] as { content: string; channelId: string };
    expect(message.content).toBe(`${WEB}/invite/${code}`);
    expect(sent.body?.['channelId']).toBe(message.channelId);
    expect((await byLuis('GET', `/api/v1/channels/${message.channelId}/messages`)).status).toBe(
      200,
    );

    // Not to someone who isn't her friend and only accepts DMs from friends (docs/02, who can
    // message you): the rules of any DM.
    await byEva('PATCH', '/api/v1/users/@me/settings', { directMessagesFrom: 'friends' });
    const toEva = await byAna('POST', `/api/v1/invites/${code}/messages`, { userId: eva.id });
    expect(toEva.status).toBe(403);
    expect(toEva.body?.['code']).toBe(ErrorCode.NOT_FRIENDS);
    await byEva('PATCH', '/api/v1/users/@me/settings', { directMessagesFrom: 'everyone' });

    // Not to a server channel either: for that you paste the link.
    const toChannel = await byAna('POST', `/api/v1/invites/${code}/messages`, {
      channelId: general,
    });
    expect(toChannel.status).toBe(404);

    // Luis joins, and without CREATE_INVITE he can't hand out Ana's invite.
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);
    const luisCode = String(
      (await byLuis('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    expect((await byEva('GET', `/api/v1/invites/${luisCode}`)).body?.['inviter']).toEqual({
      displayName: expect.any(String) as unknown,
      avatarUrl: null,
    });
    const anaView = (await byAna('GET', `/api/v1/guilds/${guild.id}`)).body as unknown as {
      roles: { id: string; permissions: string }[];
    };
    const permissions = BigInt(anaView.roles.find((r) => r.id === everyone)?.permissions ?? '0');
    expect(
      (
        await byAna('PATCH', `/api/v1/guilds/${guild.id}/roles/${everyone}`, {
          permissions: (permissions & ~Permission.CREATE_INVITE).toString(),
        })
      ).status,
    ).toBe(200);
    const withoutPermission = await byLuis('POST', `/api/v1/invites/${code}/messages`, {
      userId: ana.id,
    });
    expect(withoutPermission.status).toBe(403);
    expect((await byLuis('POST', `/api/v1/channels/${general}/invites`, {})).status).toBe(403);

    // If the inviter leaves, the invite still works but no longer carries their name.
    expect((await byLuis('DELETE', `/api/v1/guilds/${guild.id}/members/@me`)).status).toBe(204);
    const withoutInviter = await byEva('GET', `/api/v1/invites/${luisCode}`);
    expect(withoutInviter.status).toBe(200);
    expect(withoutInviter.body?.['inviter']).toBeNull();
  }, 30_000);

  it('an expired or revoked invite can be neither seen nor sent', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'De paso' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    expect((await byAna('DELETE', `/api/v1/invites/${code}`)).status).toBe(204);

    expect((await byLuis('GET', `/api/v1/invites/${code}`)).status).toBe(404);
    expect((await fetch(`${API}/api/v1/public/invites/${code}`)).status).toBe(404);
    const sent = await byAna('POST', `/api/v1/invites/${code}/messages`, { userId: luis.id });
    expect(sent.status).toBe(404);
  }, 30_000);
});

import { Permission } from '@klang/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Phase 4 as seen from the API, against the real server.
 *
 * What is tested here is not that the routes respond: it's that they **say no** to whoever
 * shouldn't get through. A wrong permission breaks nothing visible, it only shows too much,
 * and that is exactly the kind of bug that doesn't show up when testing by hand.
 *
 * Needs the infrastructure and the API running:
 *   docker compose -f infra/docker-compose.yml up -d
 *   pnpm dev
 */
/** The API being tested: the one in `.env` (`BETTER_AUTH_URL` is its public URL). */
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

  // The anonymous sign-up bucket is 10/hour per IP: repeating the test many times in a row
  // exhausts it, and without this message the failure shows up later as an error that
  // says nothing.
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);

  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };

  return { cookie, id: me.id };
}

/**
 * Registers the anonymous account, the same way the application does.
 *
 * Creating servers requires a registered account (docs/00): an anonymous user can join and
 * talk, but not found communities with an account that lives in a browser.
 */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `t${suffix}`,
      displayName: 'Probador',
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
  channels: { id: string; name: string; type: string }[];
  roles: { id: string; isEveryone: boolean; position: number }[];
  permissions: string;
}

describe('servers', () => {
  /**
   * Two people for the whole file, and a new server in each test.
   *
   * The anonymous sign-up bucket is 10/hour per IP: a pair per test exhausted the limit
   * halfway through the file and the failures had nothing to do with what was being
   * tested. What each test needs isolated is the server, not the people.
   */
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;

  beforeAll(async () => {
    luis = await createUser();
    byLuis = as(luis);
  }, 30_000);

  // Ana is new in each test: she creates a server in almost all of them, and creating
  // servers has its own limit (5 a day per person, docs/01).
  beforeEach(async () => {
    ana = await createUser();
    await register(ana);
    byAna = as(ana);
  }, 30_000);

  it('an unregistered account cannot create servers', async () => {
    const attempt = await byLuis('POST', '/api/v1/guilds', { name: 'No va' });
    expect(attempt.status).toBe(403);
  }, 30_000);

  it('is born with its @everyone, its channel and its owner, and the owner can do everything', async () => {
    const request = byAna;

    const created = await request('POST', '/api/v1/guilds', { name: 'La cueva' });
    expect(created.status).toBe(201);

    const guild = created.body as unknown as Guild;
    expect(guild.channels).toHaveLength(1);
    expect(guild.channels[0]?.name).toBe('general');

    const everyone = guild.roles.find((role) => role.isEveryone);
    expect(everyone).toBeDefined();
    expect(everyone?.position).toBe(0);

    // The owner can do everything, including ADMINISTRATOR, which isn't granted to anyone:
    // it comes from step 1 of the algorithm.
    const permissions = BigInt(guild.permissions);
    expect((permissions & Permission.ADMINISTRATOR) !== 0n).toBe(true);
    expect((permissions & Permission.MANAGE_ROLES) !== 0n).toBe(true);
  }, 30_000);

  it("whoever isn't inside doesn't even know it exists", async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Privado' }))
      .body as unknown as Guild;

    const outside = await byLuis('GET', `/api/v1/guilds/${guild.id}`);

    // 404 and not 403: confirming that it exists already tells something to whoever
    // shouldn't know.
    expect(outside.status).toBe(404);
  }, 30_000);

  it('an invite brings someone in, and a channel without VIEW_CHANNEL disappears for them', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con secretos' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const everyone = guild.roles.find((role) => role.isEveryone)?.id ?? '';

    const invite = await byAna('POST', `/api/v1/channels/${general}/invites`, {});
    expect(invite.status).toBe(201);
    const code = String(invite.body?.['code']);

    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);

    // Once inside, Luis sees the channel and can write.
    expect((await byLuis('GET', `/api/v1/channels/${general}/messages`)).status).toBe(200);

    // Ana creates a channel and takes the view away from @everyone.
    const privateChannel = await byAna('POST', `/api/v1/guilds/${guild.id}/channels`, {
      type: 'text',
      name: 'solo-jefes',
    });
    const privateId = String(privateChannel.body?.['id']);

    const close = await byAna('PUT', `/api/v1/channels/${privateId}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });
    expect(close.status).toBe(204);

    // For Luis, that channel stops existing. Not "403": 404.
    const attempt = await byLuis('GET', `/api/v1/channels/${privateId}/messages`);
    expect(attempt.status).toBe(404);

    // And Ana still sees it, because she is the owner.
    expect((await byAna('GET', `/api/v1/channels/${privateId}/messages`)).status).toBe(200);
  }, 30_000);

  it("nobody grants permissions they don't have", async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Escalada' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';

    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await byLuis('POST', `/api/v1/invites/${code}`);

    // Ana gives Luis a role that can only manage roles.
    const role = await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'Moderación',
      permissions: Permission.MANAGE_ROLES.toString(),
    });
    const roleId = String(role.body?.['id']);
    expect(
      (await byAna('PUT', `/api/v1/guilds/${guild.id}/members/${luis.id}/roles/${roleId}`)).status,
    ).toBe(204);

    // Luis tries to create himself a role with ADMINISTRATOR. It's the classic escalation:
    // the new role would be below his and would pass the hierarchy check.
    const attempt = await byLuis('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'Nada sospechoso',
      permissions: Permission.ADMINISTRATOR.toString(),
    });

    expect(attempt.status).toBe(403);
  }, 30_000);

  it('banning removes from the server and shuts the door on invites', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con portero' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );

    await byLuis('POST', `/api/v1/invites/${code}`);
    expect((await byLuis('GET', `/api/v1/guilds/${guild.id}`)).status).toBe(200);

    expect(
      (await byAna('PUT', `/api/v1/guilds/${guild.id}/bans/${luis.id}`, { reason: 'spam' })).status,
    ).toBe(204);

    // Out, and using the invite again doesn't work for him.
    expect((await byLuis('GET', `/api/v1/guilds/${guild.id}`)).status).toBe(404);
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(403);

    // And who did it is recorded, with their card so the name can be shown.
    const log = await byAna('GET', `/api/v1/guilds/${guild.id}/audit-logs`);
    const entries = log.body as unknown as {
      action: string;
      actor: { id: string } | null;
    }[];
    expect(entries.some((row) => row.action === 'member_ban' && row.actor?.id === ana.id)).toBe(
      true,
    );
  }, 30_000);

  it('a temporary ban stops shutting the door when it expires, and leaves the list', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con baneo temporal' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await byLuis('POST', `/api/v1/invites/${code}`);

    const until = new Date(Date.now() + 1500).toISOString();
    expect(
      (await byAna('PUT', `/api/v1/guilds/${guild.id}/bans/${luis.id}`, { expiresAt: until }))
        .status,
    ).toBe(204);
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(403);
    const before = (await byAna('GET', `/api/v1/guilds/${guild.id}/bans`)).body as unknown as {
      user: { id: string };
    }[];
    expect(before.map((b) => b.user.id)).toEqual([luis.id]);

    await new Promise((done) => setTimeout(done, 2000));
    expect((await byAna('GET', `/api/v1/guilds/${guild.id}/bans`)).body).toEqual([]);
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(200);
    expect((await byLuis('GET', `/api/v1/guilds/${guild.id}`)).status).toBe(200);
  }, 30_000);

  it('nobody touches the owner, however many permissions whoever tries it has', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Intocable' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await byLuis('POST', `/api/v1/invites/${code}`);

    const role = await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'Con galones',
      permissions: (Permission.BAN_MEMBERS | Permission.KICK_MEMBERS).toString(),
    });
    await byAna(
      'PUT',
      `/api/v1/guilds/${guild.id}/members/${luis.id}/roles/${String(role.body?.['id'])}`,
    );

    expect((await byLuis('PUT', `/api/v1/guilds/${guild.id}/bans/${ana.id}`)).status).toBe(403);
    expect((await byLuis('DELETE', `/api/v1/guilds/${guild.id}/members/${ana.id}`)).status).toBe(
      403,
    );
  }, 30_000);

  it('mentions only count if they can be made', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con menciones' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await byLuis('POST', `/api/v1/invites/${code}`);

    const quiet = await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'callado',
      mentionable: false,
    });
    const open = await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
      name: 'abierto',
      mentionable: true,
    });
    const quietId = String(quiet.body?.['id']);
    const openId = String(open.body?.['id']);

    // Luis doesn't have MENTION_EVERYONE: his @everyone and the non-mentionable role stay as
    // text; the person and the mentionable role do count. Someone from outside, no.
    const byHim = await byLuis('POST', `/api/v1/channels/${general}/messages`, {
      content: `@everyone <@${ana.id}> <@&${quietId}> <@&${openId}> <@1>`,
    });
    expect(byHim.status).toBe(201);
    expect(byHim.body?.['mentionsEveryone']).toBe(false);
    expect(byHim.body?.['mentionUserIds']).toEqual([ana.id]);
    expect(byHim.body?.['mentionRoleIds']).toEqual([openId]);

    // The owner has everything: for her it does count.
    const byHer = await byAna('POST', `/api/v1/channels/${general}/messages`, {
      content: `@everyone <@&${quietId}>`,
    });
    expect(byHer.body?.['mentionsEveryone']).toBe(true);
    expect(byHer.body?.['mentionRoleIds']).toEqual([quietId]);
  }, 30_000);

  it('invites can be seen before joining, are listed and are revoked', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con puerta' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, { maxUses: 5 })).body?.['code'],
    );

    // Whoever isn't inside yet sees where it leads, and nothing else.
    const view = await byLuis('GET', `/api/v1/invites/${code}`);
    expect(view.status).toBe(200);
    expect((view.body?.['guild'] as { name: string }).name).toBe('Con puerta');
    expect(view.body?.['channels']).toBeUndefined();

    // Listing them is up to whoever manages the server.
    expect((await byLuis('GET', `/api/v1/guilds/${guild.id}/invites`)).status).toBe(404);
    const list = await byAna('GET', `/api/v1/guilds/${guild.id}/invites`);
    expect((list.body as unknown as { code: string }[]).map((i) => i.code)).toContain(code);

    // Revoked, it no longer leads anywhere.
    expect((await byAna('DELETE', `/api/v1/invites/${code}`)).status).toBe(204);
    expect((await byLuis('POST', `/api/v1/invites/${code}`)).status).toBe(404);
  }, 30_000);

  it('when reordering, a channel can only hang from a category of the same server', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Ordenado' }))
      .body as unknown as Guild;
    const foreign = (await byAna('POST', '/api/v1/guilds', { name: 'Ajeno' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const create = async (guildId: string, body: object) =>
      String((await byAna('POST', `/api/v1/guilds/${guildId}/channels`, body)).body?.['id']);

    const chat = await create(guild.id, { type: 'category', name: 'Charla' });
    const other = await create(guild.id, { type: 'category', name: 'Otra' });
    const outside = await create(foreign.id, { type: 'category', name: 'De fuera' });
    const reorder = (items: object[]) =>
      byAna('PATCH', `/api/v1/guilds/${guild.id}/channels`, { items });

    // Hanging from a text channel, from a foreign category, or a category from another: no.
    expect((await reorder([{ id: chat, position: 0, parentId: general }])).status).toBe(400);
    expect((await reorder([{ id: general, position: 0, parentId: outside }])).status).toBe(400);
    expect((await reorder([{ id: other, position: 0, parentId: chat }])).status).toBe(400);
    expect((await reorder([{ id: outside, position: 0, parentId: null }])).status).toBe(404);

    // The normal case: `general` inside `Charla`.
    expect((await reorder([{ id: general, position: 0, parentId: chat }])).status).toBe(204);
    const view = await byAna('GET', `/api/v1/guilds/${guild.id}`);
    const channels = view.body?.['channels'] as { id: string; parentId: string | null }[];
    expect(channels.find((c) => c.id === general)?.parentId).toBe(chat);
  }, 30_000);

  it("channels inherit their category's permissions, and their own win", async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Con categorías' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const everyone = guild.roles.find((role) => role.isEveryone)?.id ?? '';
    const create = async (body: object) =>
      String((await byAna('POST', `/api/v1/guilds/${guild.id}/channels`, body)).body?.['id']);
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    await byLuis('POST', `/api/v1/invites/${code}`);

    const staff = await create({ type: 'category', name: 'Staff' });
    const chat = await create({ type: 'text', name: 'charla', parentId: staff });
    const read = async () => (await byLuis('GET', `/api/v1/channels/${chat}/messages`)).status;
    const write = async () =>
      (await byLuis('POST', `/api/v1/channels/${chat}/messages`, { content: 'hola' })).status;
    const luisSees = async () =>
      (
        (await byLuis('GET', `/api/v1/guilds/${guild.id}`)).body?.['channels'] as {
          id: string;
        }[]
      ).some((c) => c.id === chat);
    const overwrite = (channel: string, allow: bigint, deny: bigint) =>
      byAna('PUT', `/api/v1/channels/${channel}/permissions/${everyone}`, {
        targetType: 'role',
        allow: allow.toString(),
        deny: deny.toString(),
      });

    expect(await read()).toBe(200);

    // The category is closed: `charla`, which has no overwrites of its own, closes with it.
    expect((await overwrite(staff, 0n, Permission.VIEW_CHANNEL)).status).toBe(204);
    expect(await read()).toBe(404);
    expect(await write()).toBe(404);
    expect(await luisSees()).toBe(false);

    // An overwrite on the channel itself wins over the category's.
    expect((await overwrite(chat, Permission.VIEW_CHANNEL, 0n)).status).toBe(204);
    expect(await read()).toBe(200);
    expect(await write()).toBe(201);
    expect(await luisSees()).toBe(true);
    expect((await byAna('DELETE', `/api/v1/channels/${chat}/permissions/${everyone}`)).status).toBe(
      204,
    );
    expect(await read()).toBe(404);

    // Moving it changes what it inherits: outside the category it's visible; inside, not.
    expect((await byAna('PATCH', `/api/v1/channels/${chat}`, { parentId: null })).status).toBe(200);
    expect(await read()).toBe(200);
    const reorder = (parentId: string | null) =>
      byAna('PATCH', `/api/v1/guilds/${guild.id}/channels`, {
        items: [{ id: chat, position: 1, parentId }],
      });
    expect((await reorder(staff)).status).toBe(204);
    expect(await read()).toBe(404);

    // Moving is touching permissions: with MANAGE_CHANNELS alone, it can't be taken out of
    // the category.
    const role = String(
      (
        await byAna('POST', `/api/v1/guilds/${guild.id}/roles`, {
          name: 'Ordenar',
          permissions: Permission.MANAGE_CHANNELS.toString(),
        })
      ).body?.['id'],
    );
    await byAna('PUT', `/api/v1/guilds/${guild.id}/members/${luis.id}/roles/${role}`);
    expect((await byLuis('PATCH', `/api/v1/channels/${general}`, { parentId: staff })).status).toBe(
      403,
    );
    expect(
      (
        await byLuis('PATCH', `/api/v1/guilds/${guild.id}/channels`, {
          items: [{ id: chat, position: 1, parentId: null }],
        })
      ).status,
    ).toBe(404);
    // Reordering without changing category still only requires MANAGE_CHANNELS.
    expect(
      (
        await byLuis('PATCH', `/api/v1/guilds/${guild.id}/channels`, {
          items: [{ id: general, position: 3, parentId: null }],
        })
      ).status,
    ).toBe(204);
    expect(await read()).toBe(404);

    // Deleting the category doesn't expose what was inside: the channel keeps it.
    expect((await byAna('DELETE', `/api/v1/channels/${staff}`)).status).toBe(204);
    expect(await read()).toBe(404);
    const anaView = await byAna('GET', `/api/v1/guilds/${guild.id}`);
    const loose = (anaView.body?.['channels'] as { id: string; parentId: string | null }[]).find(
      (c) => c.id === chat,
    );
    expect(loose?.parentId).toBeNull();
  }, 30_000);

  it('the member count counts each person only once', async () => {
    const guild = (await byAna('POST', '/api/v1/guilds', { name: 'Contado' }))
      .body as unknown as Guild;
    const general = guild.channels[0]?.id ?? '';
    const code = String(
      (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body?.['code'],
    );
    const people = async () =>
      ((await byLuis('GET', `/api/v1/invites/${code}`)).body?.['guild'] as { memberCount: number })
        .memberCount;

    expect(await people()).toBe(1);

    // Joining, and using the invite again once inside, adds one.
    await byLuis('POST', `/api/v1/invites/${code}`);
    await byLuis('POST', `/api/v1/invites/${code}`);
    expect(await people()).toBe(2);

    expect((await byLuis('DELETE', `/api/v1/guilds/${guild.id}/members/@me`)).status).toBe(204);
    expect(await people()).toBe(1);
  }, 30_000);
});

import { sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * A channel's member list only shows whoever can see it, as in Discord: in a private channel
 * whoever can't get in doesn't show, and the groups only count those people.
 */

const VIEW_CHANNEL = '1';

interface ApiResponse {
  readonly id: string;
  readonly code?: string;
  readonly channels?: readonly { id: string; type: string }[];
  readonly roles?: readonly { id: string; isEveryone: boolean }[];
}

/**
 * Ana (registered, owner) sets up a server with the Staff role, a text channel and a voice
 * one closed to @everyone and open to Staff, and brings the others in through an invite.
 */
async function setUp(name: string, others: readonly string[]) {
  // One request context per person: they share the cookie jar (e2e/utils).
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);

  const asAna = async (method: 'POST' | 'PUT' | 'DELETE', path: string, data?: object) => {
    const response = await ctx.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: ana.cookie },
      ...(data === undefined ? {} : { data }),
    });
    expect(response.ok(), `${method} ${path}`).toBe(true);
    return (await response.json().catch(() => ({}))) as ApiResponse;
  };

  const server = await asAna('POST', '/api/v1/guilds', { name });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const everyone = server.roles?.find((r) => r.isEveryone)?.id ?? '';
  const staffRole = await asAna('POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Staff' });
  const staff = await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'staff',
  });
  const room = await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Sala del staff',
  });
  for (const channel of [staff.id, room.id]) {
    await asAna('PUT', `/api/v1/channels/${channel}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL,
    });
    await asAna('PUT', `/api/v1/channels/${channel}/permissions/${staffRole.id}`, {
      targetType: 'role',
      allow: VIEW_CHANNEL,
      deny: '0',
    });
  }

  const { code } = await asAna('POST', `/api/v1/channels/${general}/invites`, {});
  const people = new Map<string, TestUser>();
  for (const theirName of others) {
    const theirs: APIRequestContext = await apiRequest.newContext();
    const who = await createUser(theirs, theirName);
    const join = await theirs.post(`${API}/api/v1/invites/${String(code)}`, {
      headers: { ...ORIGIN, cookie: who.cookie },
    });
    expect(join.ok()).toBe(true);
    people.set(theirName, who);
  }

  const role = (method: 'PUT' | 'DELETE', who: TestUser) =>
    asAna(method, `/api/v1/guilds/${server.id}/members/${who.id}/roles/${staffRole.id}`);

  return { ana, asAna, server, general, everyone, staff, room, people, role };
}

/** The right-hand list: a row per name and a group's header with its number. */
function list(page: Page) {
  const members = page.getByRole('complementary', { name: 'Miembros del servidor' });
  return {
    row: (name: string) => members.getByRole('listitem').filter({ hasText: name }),
    group: (title: string, count: number) =>
      members.getByRole('heading', { name: `${title} — ${String(count)}` }),
  };
}

/**
 * Giving or removing the role that opens the channel shows live, without reloading. The same
 * in a voice channel's chat, through its `VIEW_CHANNEL`.
 */
test("a private channel's list only shows whoever can see it, and changes live", async ({
  page,
}) => {
  const { ana, asAna, server, general, everyone, staff, room, people, role } = await setUp(
    'Con sala privada',
    ['Luis', 'Marta'],
  );
  const luis = people.get('Luis');
  const marta = people.get('Marta');
  if (!luis || !marta) throw new Error('Luis and Marta missing.');
  await role('PUT', marta);

  await signIn(page, ana);
  const { row, group } = list(page);

  // Ana is connected; Luis and Marta haven't opened the app.
  await test.step('in #general, the whole server', async () => {
    await page.goto(`/servers/${server.id}/${general}`);
    await expect(row('Luis')).toBeVisible();
    await expect(row('Marta')).toBeVisible();
    await expect(row('Ana')).toBeVisible();
    await expect(group('En línea', 1)).toBeVisible();
    await expect(group('Desconectados', 2)).toBeVisible();
  });

  await test.step('in #staff, whoever can see it: without Luis, and the numbers add up', async () => {
    await page.goto(`/servers/${server.id}/${staff.id}`);
    await expect(row('Marta')).toBeVisible();
    await expect(row('Ana')).toBeVisible();
    await expect(row('Luis')).toHaveCount(0);
    await expect(group('En línea', 1)).toBeVisible();
    await expect(group('Desconectados', 1)).toBeVisible();
  });

  await test.step('when given the role, he appears live (and is still offline)', async () => {
    await role('PUT', luis);
    await expect(row('Luis')).toBeVisible();
    await expect(group('Desconectados', 2)).toBeVisible();
    await expect(group('En línea', 1)).toBeVisible();
  });

  await test.step('when it is removed, he disappears live', async () => {
    await role('DELETE', luis);
    await expect(row('Luis')).toHaveCount(0);
    await expect(group('Desconectados', 1)).toBeVisible();
  });

  await test.step("the voice channel's chat filters the same way", async () => {
    await page.goto(`/servers/${server.id}/${room.id}`);
    await expect(row('Marta')).toBeVisible();
    await expect(row('Luis')).toHaveCount(0);
    await expect(group('Desconectados', 1)).toBeVisible();
  });

  await test.step('opening the channel to everyone brings him back, without reloading', async () => {
    await asAna('DELETE', `/api/v1/channels/${room.id}/permissions/${everyone}`);
    await expect(row('Luis')).toBeVisible();
    await expect(group('Desconectados', 2)).toBeVisible();
  });
});

/**
 * In a large server, the first page of members (100) may not bring anyone who can see the
 * private channel. The list asks for the next ones on its own until it fills the panel or
 * runs out, without needing to scroll in a list that has nowhere to move.
 */
test("in a large server, a private channel's list asks for the pages it's missing", async ({
  page,
}) => {
  const { ana, server, staff, people, role } = await setUp('Grande con sala', ['Marta']);
  const marta = people.get('Marta');
  if (!marta) throw new Error('Marta missing.');
  await role('PUT', marta);

  // 250 filler people, with ids from a second before Marta (pages go by id: she falls in the
  // third). Worker 31 is the tests' one (docs/02, IDs).
  const base = (BigInt(marta.id) >> 22n) - 1000n;
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  sql(`
    with nuevos as (
      insert into users (id, username, display_name, email)
      select (${base.toString()}::bigint << 22) | (31 << 17) | (31 << 12) | n,
             'relleno_${tag}_' || n, 'Relleno ' || n, 'relleno_${tag}_' || n || '@ejemplo.com'
      from generate_series(1, 250) as n
      returning id
    )
    insert into guild_members (guild_id, user_id) select ${server.id}, id from nuevos;
  `);

  await signIn(page, ana);
  const { row, group } = list(page);

  await page.goto(`/servers/${server.id}/${staff.id}`);
  await expect(row('Marta')).toBeVisible({ timeout: 15_000 });
  await expect(group('En línea', 1)).toBeVisible();
  await expect(group('Desconectados', 1)).toBeVisible();
  await expect(row('Relleno')).toHaveCount(0);
});

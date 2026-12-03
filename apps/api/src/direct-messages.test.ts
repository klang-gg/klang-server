import { ErrorCode, type PublicUser } from '@klang/shared';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * "Who can send you direct messages" (docs/02, who can message you), against the
 * real API (the one in the `.env`): opening a new DM, each message of one that already exists,
 * groups (they are still between friends) and the limit on opening new DMs.
 *
 * Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

async function createUser(name: string): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `m${suffix}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username,
      displayName: name,
      email: `${username}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  const me = (await registration.json()) as PublicUser;
  return { cookie, id: me.id, username };
}

async function request(user: User, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...WEB, 'content-type': 'application/json', cookie: user.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
  };
}

const openDm = (from: User, to: User) =>
  request(from, 'POST', '/api/v1/users/@me/channels', { recipientIds: [to.id] });

const write = (from: User, channelId: string, content: string) =>
  request(from, 'POST', `/api/v1/channels/${channelId}/messages`, { content, nonce: content });

const setDmsFrom = (user: User, directMessagesFrom: string) =>
  request(user, 'PATCH', '/api/v1/users/@me/settings', { directMessagesFrom });

async function becomeFriends(a: User, b: User): Promise<void> {
  await request(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  await request(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, { type: 'friend' });
}

describe('who can send you direct messages', () => {
  let ana: User;
  let luis: User;
  let marta: User;

  beforeAll(async () => {
    [ana, luis, marta] = await Promise.all([
      createUser('Ana'),
      createUser('Luis'),
      createUser('Marta'),
    ]);
  }, 60_000);

  it('by default it is "Everyone", and it shows up in the settings', async () => {
    const settings = await request(ana, 'GET', '/api/v1/users/@me/settings');
    expect(settings.body?.['directMessagesFrom']).toBe('everyone');

    const bad = await setDmsFrom(ana, 'nadie');
    expect(bad.status).toBe(400);
  });

  it('with "Everyone", a stranger opens the DM and writes', async () => {
    const dm = await openDm(luis, ana);
    expect(dm.status).toBe(200);
    const channelId = dm.body?.['channelId'] as string;
    expect((await write(luis, channelId, 'hola, Ana')).status).toBe(201);
  });

  it('with "Friends only", a new one does not open (4003) and the existing one is cut off (4003)', async () => {
    const existing = await openDm(luis, ana);
    const channelId = existing.body?.['channelId'] as string;

    await setDmsFrom(ana, 'friends');
    try {
      // A new one: Marta isn't Ana's friend.
      const fresh = await openDm(marta, ana);
      expect(fresh.status).toBe(403);
      expect(fresh.body?.['code']).toBe(ErrorCode.NOT_FRIENDS);

      // The existing one can be opened (read), but not written in: Ana has never
      // replied to Luis.
      expect((await openDm(luis, ana)).status).toBe(200);
      const message = await write(luis, channelId, 'sigo aquí');
      expect(message.status).toBe(403);
      expect(message.body?.['code']).toBe(ErrorCode.NOT_FRIENDS);
      expect((await request(luis, 'GET', `/api/v1/channels/${channelId}/messages`)).status).toBe(
        200,
      );
    } finally {
      await setDmsFrom(ana, 'everyone');
    }
  });

  it('whoever has already written to you can be replied to, even with "Friends only"', async () => {
    // Marta, with "Friends only", writes to Luis (who accepts everyone).
    await setDmsFrom(marta, 'friends');
    try {
      const dm = await openDm(marta, luis);
      expect(dm.status).toBe(200);
      const channelId = dm.body?.['channelId'] as string;
      expect((await write(marta, channelId, 'te escribo yo')).status).toBe(201);

      // Luis replies: Marta wrote first.
      expect((await write(luis, channelId, 'y yo te contesto')).status).toBe(201);
    } finally {
      await setDmsFrom(marta, 'everyone');
    }
  });

  it('with "People you share a server with", without a server 4009; with one, yes', async () => {
    const stranger = await createUser('Extraña');
    await setDmsFrom(ana, 'mutual_servers');
    try {
      const noServer = await openDm(stranger, ana);
      expect(noServer.status).toBe(403);
      expect(noServer.body?.['code']).toBe(ErrorCode.NO_MUTUAL_SERVER);

      // Ana creates a server and invites her.
      const server = await request(ana, 'POST', '/api/v1/guilds', { name: 'De Ana' });
      const channel = (server.body as { channels: { id: string }[] }).channels[0]?.id ?? '';
      const invite = await request(ana, 'POST', `/api/v1/channels/${channel}/invites`, {});
      const code = invite.body?.['code'] as string;
      expect((await request(stranger, 'POST', `/api/v1/invites/${code}`)).status).toBe(200);

      const withServer = await openDm(stranger, ana);
      expect(withServer.status).toBe(200);
      const channelId = withServer.body?.['channelId'] as string;
      expect((await write(stranger, channelId, 'nos vimos en tu servidor')).status).toBe(201);
    } finally {
      await setDmsFrom(ana, 'everyone');
    }
  }, 30_000);

  it('friends always can, and a block always closes it (4002)', async () => {
    const pepa = await createUser('Pepa');
    await becomeFriends(pepa, marta);
    await setDmsFrom(marta, 'friends');
    try {
      const dm = await openDm(pepa, marta);
      expect(dm.status).toBe(200);
      const channelId = dm.body?.['channelId'] as string;
      expect((await write(pepa, channelId, 'somos amigas')).status).toBe(201);

      await request(marta, 'PUT', `/api/v1/users/@me/relationships/${pepa.id}`, {
        type: 'blocked',
      });
      const blocked = await write(pepa, channelId, '¿me oyes?');
      expect(blocked.status).toBe(403);
      expect(blocked.body?.['code']).toBe(ErrorCode.BLOCKED_BY_USER);
      // And whoever blocks can't write either: the block closes both ways.
      expect((await write(marta, channelId, 'adiós')).body?.['code']).toBe(
        ErrorCode.BLOCKED_BY_USER,
      );
      expect((await openDm(pepa, marta)).body?.['code']).toBe(ErrorCode.BLOCKED_BY_USER);
    } finally {
      await setDmsFrom(marta, 'everyone');
    }
  });

  it('groups are still between friends, even if anyone can write to you', async () => {
    const group = await request(luis, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [ana.id, marta.id],
      name: 'sin ser amigos',
    });
    expect(group.status).toBe(403);
    expect(group.body?.['code']).toBe(ErrorCode.NOT_FRIENDS);
  });

  it('opening new DMs has a limit; going back to an existing one does not', async () => {
    const pushy = await createUser('Insistente');
    const others = await Promise.all(
      Array.from({ length: 11 }, (_, i) => createUser(`Otra ${String(i)}`)),
    );

    const statuses: number[] = [];
    for (const other of others) statuses.push((await openDm(pushy, other)).status);
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(statuses[10]).toBe(429);

    // Going back to a conversation they already have neither spends nor hits the limit.
    const first = others[0];
    if (!first) throw new Error('Users are missing.');
    expect((await openDm(pushy, first)).status).toBe(200);
  }, 60_000);
});

describe('opening the same DM twice at once', () => {
  it('gives one conversation, not two (a bot running twice, two tabs)', async () => {
    const [ana, luis] = await Promise.all([createUser('Ana'), createUser('Luis')]);
    // Both ways and several at once: without the lock per pair, each found none and created one.
    const opened = await Promise.all([
      openDm(ana, luis),
      openDm(luis, ana),
      openDm(ana, luis),
      openDm(luis, ana),
    ]);
    for (const dm of opened) expect(dm.status).toBe(200);
    const ids = new Set(opened.map((dm) => dm.body?.['channelId']));
    expect(ids.size).toBe(1);
  }, 60_000);
});

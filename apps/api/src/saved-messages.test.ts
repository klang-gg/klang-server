import { createDatabase, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { MAX_SAVED_MESSAGES, SAVED_MESSAGES_PAGE_SIZE, generate } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Saved messages (docs/02, `saved_messages`) against the real API (the one in `.env`, like
 * search-and-pin.test.ts) and Postgres, with their notices on each person's channel. What
 * matters: only what you can see gets saved, the list never shows what you no longer see or
 * has been deleted (and even so it isn't cut short), the cap of 500, and that nobody sees
 * someone else's.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

const VIEW_CHANNEL = 1n << 0n;

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

interface Message {
  readonly id: string;
  readonly channelId: string;
  readonly content: string;
}

interface Page {
  readonly saved: { id: string; message: Message }[];
  readonly nextCursor: string | null;
}

async function createUser(): Promise<User> {
  const signup = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  if (!signup.ok) throw new Error(`Could not create the user (HTTP ${String(signup.status)}).`);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<User> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `g${suffix}`,
      displayName: 'Guardadora',
      email: `g${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  // Registering changes the username, which is what friends search for.
  const me = (await (
    await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: user.cookie } })
  ).json()) as { username: string };
  return { ...user, username: me.username };
}

function as(user: User) {
  return async (method: string, path: string, body?: unknown): Promise<ApiResponse> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: user.cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
  };
}

async function becomeFriends(a: User, b: User): Promise<void> {
  await as(b)('POST', '/api/v1/users/@me/relationships', { username: a.username });
  await as(a)('PUT', `/api/v1/users/@me/relationships/${b.id}`, { type: 'friend' });
}

const route = (messageId: string) => `/api/v1/users/@me/saved-messages/${messageId}`;

/** What arrives on a person's channel (what the gateway hands out to their sessions). */
async function listen(user: User) {
  const notices: { event: string; data: unknown }[] = [];
  const listener = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
  await listener.subscribe(`user:${user.id}`);
  listener.on('message', (_channel: string, message: string) => {
    notices.push(JSON.parse(message) as { event: string; data: unknown });
  });
  return {
    saved: () =>
      notices.filter(
        (notice) =>
          notice.event === GatewayEvent.SAVED_MESSAGE_ADD ||
          notice.event === GatewayEvent.SAVED_MESSAGE_REMOVE,
      ),
    close: () => listener.quit(),
  };
}

const { db, sql } = createDatabase(process.env['DATABASE_URL'] ?? '', { max: 2 });

afterAll(async () => {
  await sql.end();
});

describe('saved messages', () => {
  let ana: User;
  let luis: User;
  let byAna: ReturnType<typeof as>;
  let byLuis: ReturnType<typeof as>;
  /** Ana and Luis's DM. */
  let dm: { channelId: string; guildId: string };
  /** Ana's server: an open channel and a private one Luis can't reach. */
  let guild: { id: string; general: string; hidden: string };

  const send = async (
    who: ReturnType<typeof as>,
    channel: string,
    content: string,
  ): Promise<string> => {
    // Five every five seconds per channel (docs/01): this test has a few to spare.
    let sent = await who('POST', `/api/v1/channels/${channel}/messages`, { content });
    for (let attempt = 0; sent.status === 429 && attempt < 10; attempt++) {
      await new Promise((done) => setTimeout(done, 1_000));
      sent = await who('POST', `/api/v1/channels/${channel}/messages`, { content });
    }
    expect(sent.status).toBe(201);
    return (sent.body as Message).id;
  };

  const list = async (
    who: ReturnType<typeof as>,
    before?: string,
  ): Promise<{ status: number; body: Page }> => {
    const response = await who(
      'GET',
      `/api/v1/users/@me/saved-messages${before === undefined ? '' : `?before=${before}`}`,
    );
    return { status: response.status, body: response.body as Page };
  };

  const ids = async (who: ReturnType<typeof as>): Promise<string[]> =>
    ((await who('GET', '/api/v1/users/@me/saved-messages/ids')).body as { ids: string[] }).ids;

  /** Messages seeded in the database: through the API, the send limit would take too long. */
  const seedMessages = async (channel: string, count: number, author: string) => {
    const rows = Array.from({ length: count }, (_, i) => ({
      id: generate(),
      channelId: BigInt(channel),
      guildId: BigInt(guild.id),
      authorId: BigInt(author),
      content: `sembrado ${String(i)}`,
    }));
    await db.insert(schema.messages).values(rows);
    return rows.map((row) => row.id);
  };

  beforeAll(async () => {
    ana = await register(await createUser());
    luis = await createUser();
    byAna = as(ana);
    byLuis = as(luis);
    await becomeFriends(ana, luis);

    dm = (await byLuis('POST', '/api/v1/users/@me/channels', { recipientIds: [ana.id] })).body as {
      channelId: string;
      guildId: string;
    };

    const created = (await byAna('POST', '/api/v1/guilds', { name: 'Archivo' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const hidden = (
      (
        await byAna('POST', `/api/v1/guilds/${created.id}/channels`, {
          type: 'text',
          name: 'secreto',
        })
      ).body as { id: string }
    ).id;
    await byAna('PUT', `/api/v1/channels/${hidden}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL.toString(),
    });
    guild = { id: created.id, general, hidden };

    const invite = (await byAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await byLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  it('saving, seeing it in the list and in the ids, and notifying only the saver’s sessions', async () => {
    const luisHears = await listen(luis);
    const anaHears = await listen(ana);
    try {
      const message = await send(byAna, dm.channelId, 'la receta de las croquetas');

      const saved = await byLuis('PUT', route(message), { channelId: dm.channelId });
      expect(saved.status).toBe(204);

      const page = await list(byLuis);
      expect(page.status).toBe(200);
      expect(page.body.saved).toHaveLength(1);
      expect(page.body.saved[0]?.message.id).toBe(message);
      expect(page.body.saved[0]?.message.content).toBe('la receta de las croquetas');
      expect(page.body.nextCursor).toBeNull();
      expect(await ids(byLuis)).toEqual([message]);

      await expect
        .poll(() => luisHears.saved())
        .toEqual([{ event: GatewayEvent.SAVED_MESSAGE_ADD, data: { messageId: message } }]);

      // Saving it again makes no new row and sends no notice.
      expect((await byLuis('PUT', route(message), { channelId: dm.channelId })).status).toBe(204);
      expect(await ids(byLuis)).toEqual([message]);

      // Removing it notifies; removing one that wasn't there doesn't (and it's not an error).
      expect((await byLuis('DELETE', route(message))).status).toBe(204);
      expect(await ids(byLuis)).toEqual([]);
      expect((await list(byLuis)).body.saved).toEqual([]);
      expect((await byLuis('DELETE', route(message))).status).toBe(204);
      await expect.poll(() => luisHears.saved()).toHaveLength(2);
      expect(luisHears.saved()[1]).toEqual({
        event: GatewayEvent.SAVED_MESSAGE_REMOVE,
        data: { messageId: message },
      });

      // Nothing has reached Ana (the author, and the other one in the DM).
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(luisHears.saved()).toHaveLength(2);
      expect(anaHears.saved()).toEqual([]);
    } finally {
      await luisHears.close();
      await anaHears.close();
    }
  }, 30_000);

  it('each one sees their own: someone else’s show up neither in the list nor in the ids', async () => {
    const message = await send(byAna, guild.general, 'normas del archivo');
    expect((await byAna('PUT', route(message), { channelId: guild.general })).status).toBe(204);

    expect(await ids(byAna)).toContain(message);
    expect(await ids(byLuis)).not.toContain(message);
    expect((await list(byLuis)).body.saved.map((s) => s.message.id)).not.toContain(message);

    // And removing it from another account doesn't touch Ana's.
    expect((await byLuis('DELETE', route(message))).status).toBe(204);
    expect(await ids(byAna)).toContain(message);
    await byAna('DELETE', route(message));
  }, 30_000);

  it('only what you can see gets saved, from that conversation and not deleted', async () => {
    const secret = await send(byAna, guild.hidden, 'lo del privado');
    // A channel he can't see: for him it doesn't exist.
    expect((await byLuis('PUT', route(secret), { channelId: guild.hidden })).status).toBe(404);
    // Not even through the door of another channel he does see.
    expect((await byLuis('PUT', route(secret), { channelId: guild.general })).status).toBe(404);

    const deleted = await send(byAna, guild.general, 'me voy a borrar');
    expect(
      (await byAna('DELETE', `/api/v1/channels/${guild.general}/messages/${deleted}`)).status,
    ).toBe(204);
    expect((await byLuis('PUT', route(deleted), { channelId: guild.general })).status).toBe(404);

    // Malformed, 400; without a session, 401.
    expect((await byLuis('PUT', route(secret), {})).status).toBe(400);
    expect((await byLuis('PUT', route(secret), { channelId: 'hola' })).status).toBe(400);
    expect((await byLuis('PUT', route(secret), { channelId: guild.general, otra: 1 })).status).toBe(
      400,
    );
    expect((await byLuis('PUT', route('hola'), { channelId: guild.general })).status).toBe(400);
    expect((await byLuis('GET', '/api/v1/users/@me/saved-messages?before=hola')).status).toBe(400);
    const anonymous = await fetch(`${API}/api/v1/users/@me/saved-messages`, { headers: ORIGIN });
    expect(anonymous.status).toBe(401);
    expect(await ids(byLuis)).toEqual([]);
  }, 30_000);

  it('what is deleted or no longer visible stops showing (the row stays), and comes back if you regain access', async () => {
    const keepable = await send(byAna, guild.general, 'guárdame');
    const willBeDeleted = await send(byAna, guild.general, 'guárdame, que me borran');
    expect((await byLuis('PUT', route(keepable), { channelId: guild.general })).status).toBe(204);
    expect((await byLuis('PUT', route(willBeDeleted), { channelId: guild.general })).status).toBe(
      204,
    );
    expect((await list(byLuis)).body.saved.map((s) => s.message.id)).toEqual([
      willBeDeleted,
      keepable,
    ]);

    await byAna('DELETE', `/api/v1/channels/${guild.general}/messages/${willBeDeleted}`);
    expect((await list(byLuis)).body.saved.map((s) => s.message.id)).toEqual([keepable]);
    // The ids remain: the row stays, and counts towards the cap until you remove it.
    expect(await ids(byLuis)).toEqual([willBeDeleted, keepable]);

    // Ana takes the channel away from Luis: the saved one stops showing; she gives it back, and it returns.
    const everyone = (
      (await byAna('GET', `/api/v1/guilds/${guild.id}`)).body as {
        roles: { id: string; isEveryone: boolean }[];
      }
    ).roles.find((role) => role.isEveryone)?.id;
    await byAna('PUT', `/api/v1/channels/${guild.general}/permissions/${everyone ?? ''}`, {
      targetType: 'role',
      allow: '0',
      deny: VIEW_CHANNEL.toString(),
    });
    try {
      await expect.poll(async () => (await list(byLuis)).body.saved).toEqual([]);
    } finally {
      await byAna('DELETE', `/api/v1/channels/${guild.general}/permissions/${everyone ?? ''}`);
    }
    await expect
      .poll(async () => (await list(byLuis)).body.saved.map((s) => s.message.id))
      .toEqual([keepable]);

    await byLuis('DELETE', route(keepable));
    await byLuis('DELETE', route(willBeDeleted));
  }, 30_000);

  it('in pages of 25 by cursor, without being cut short even if a page has gaps', async () => {
    // Thirty from general and five from the private one (which Luis can't see), saved in the
    // database one by one, from oldest to newest: the private ones, among the newest.
    const fromGeneral = await seedMessages(guild.general, 30, ana.id);
    const fromHidden = await seedMessages(guild.hidden, 5, ana.id);
    const order = [...fromGeneral.slice(0, 20), ...fromHidden, ...fromGeneral.slice(20)];
    const rows = order.map((messageId) => ({
      id: generate(),
      userId: BigInt(luis.id),
      messageId,
      channelId: fromHidden.includes(messageId) ? BigInt(guild.hidden) : BigInt(guild.general),
    }));
    await db.insert(schema.savedMessages).values(rows);

    try {
      const first = await list(byLuis);
      // The 25 newest rows: 10 from general, 5 from the private one (out) and 10 more from general.
      expect(first.body.saved).toHaveLength(SAVED_MESSAGES_PAGE_SIZE - 5);
      expect(first.body.saved.map((s) => s.message.id)).toEqual(
        fromGeneral
          .slice(10)
          .reverse()
          .map((id) => id.toString()),
      );
      const oldestRow = rows.at(-SAVED_MESSAGES_PAGE_SIZE);
      expect(first.body.nextCursor).toBe(oldestRow?.id.toString());

      const second = await list(byLuis, first.body.nextCursor ?? '');
      expect(second.body.saved.map((s) => s.message.id)).toEqual(
        fromGeneral
          .slice(0, 10)
          .reverse()
          .map((id) => id.toString()),
      );
      expect(second.body.nextCursor).toBeNull();
      // Each saved entry carries the id from when it was saved, which is the order.
      expect(second.body.saved[0]?.id).toBe(rows[9]?.id.toString());
    } finally {
      await db.delete(schema.savedMessages).where(
        inArray(
          schema.savedMessages.id,
          rows.map((row) => row.id),
        ),
      );
    }
  }, 30_000);

  it('at most 500 per person: the next one doesn’t fit, and one already there is not an error', async () => {
    const alreadySaved = await send(byAna, dm.channelId, 'el primero');
    expect((await byLuis('PUT', route(alreadySaved), { channelId: dm.channelId })).status).toBe(
      204,
    );
    // The other 499, seeded (with no message behind them: it doesn't matter for the cap).
    const filler = Array.from({ length: MAX_SAVED_MESSAGES - 1 }, () => ({
      id: generate(),
      userId: BigInt(luis.id),
      messageId: generate(),
      channelId: BigInt(dm.channelId),
    }));
    await db.insert(schema.savedMessages).values(filler);

    try {
      const another = await send(byAna, dm.channelId, 'el que no cabe');
      const full = await byLuis('PUT', route(another), { channelId: dm.channelId });
      expect(full.status).toBe(400);
      expect((full.body as { code: number }).code).toBe(6080);
      expect((await byLuis('PUT', route(alreadySaved), { channelId: dm.channelId })).status).toBe(
        204,
      );
      expect(await ids(byLuis)).toHaveLength(MAX_SAVED_MESSAGES);

      // Removing one, it fits.
      expect((await byLuis('DELETE', route(alreadySaved))).status).toBe(204);
      expect((await byLuis('PUT', route(another), { channelId: dm.channelId })).status).toBe(204);
      await byLuis('DELETE', route(another));
    } finally {
      await db.delete(schema.savedMessages).where(
        inArray(
          schema.savedMessages.id,
          filler.map((row) => row.id),
        ),
      );
    }
  }, 30_000);

  it('they go in the export (GDPR) and go away when the account is deleted', async () => {
    const eva = await createUser();
    await becomeFriends(ana, { ...eva, username: eva.username });
    const byEva = as(eva);
    const conversation = (
      await byEva('POST', '/api/v1/users/@me/channels', {
        recipientIds: [ana.id],
      })
    ).body as { channelId: string };
    const message = await send(byAna, conversation.channelId, 'para la exportación');
    expect((await byEva('PUT', route(message), { channelId: conversation.channelId })).status).toBe(
      204,
    );

    const exported = await byEva('GET', '/api/v1/users/@me/export');
    expect(exported.status).toBe(200);
    const data = exported.body as {
      savedMessages: { messageId: string; channelId: string; savedAt: string }[];
    };
    expect(
      data.savedMessages.map(({ messageId, channelId }) => ({ messageId, channelId })),
    ).toEqual([{ messageId: message, channelId: conversation.channelId }]);
    expect(Number.isNaN(Date.parse(data.savedMessages[0]?.savedAt ?? ''))).toBe(false);

    // An anonymous account is deleted on the spot, by typing its username.
    const deletion = await byEva('POST', '/api/v1/users/@me/deletion', { username: eva.username });
    expect(deletion.status).toBe(200);
    const remaining = await db
      .select({ id: schema.savedMessages.id })
      .from(schema.savedMessages)
      .where(eq(schema.savedMessages.userId, BigInt(eva.id)))
      .limit(1);
    expect(remaining).toEqual([]);
  }, 30_000);

  it('saving and removing have their limit: 30 per minute per person', async () => {
    const pablo = await createUser();
    const byPablo = as(pablo);
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push((await byPablo('DELETE', route(String(1000 + i)))).status);
    }
    expect(statuses.slice(0, 30).every((status) => status === 204)).toBe(true);
    expect(statuses[30]).toBe(429);
  }, 30_000);
});

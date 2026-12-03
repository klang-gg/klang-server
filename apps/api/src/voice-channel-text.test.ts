import { beforeAll, describe, expect, it } from 'vitest';

/**
 * The chat of voice channels (docs/05, text in voice channels), against the real API
 * (the one in the `.env`, like servers.test.ts). The voice channel is also its own
 * conversation: same id, the same message pipeline and the text permissions evaluated on
 * it, whether you're connected or not. A category has no conversation.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};

const VIEW_CHANNEL = 1n << 0n;
const SEND_MESSAGES = 1n << 1n;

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

/** Creating servers is for registered accounts (docs/00). */
async function register(user: User): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: user.cookie },
    body: JSON.stringify({
      username: `v${suffix}`,
      displayName: 'Charla',
      email: `v${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
}

interface ApiResponse {
  readonly status: number;
  readonly body: unknown;
}

function actingAs(user: User) {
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

interface Message {
  readonly id: string;
  readonly channelId: string;
  readonly content: string;
}

describe('text in voice channels', () => {
  let asAna: ReturnType<typeof actingAs>;
  let asLuis: ReturnType<typeof actingAs>;
  let server: string;
  let everyone: string;
  /** An open voice channel, with nobody connected. */
  let lounge: string;

  const createChannel = async (
    type: 'text' | 'voice' | 'category',
    name: string,
    parentId?: string,
  ): Promise<string> => {
    const created = await asAna('POST', `/api/v1/guilds/${server}/channels`, {
      type,
      name,
      ...(parentId === undefined ? {} : { parentId }),
    });
    expect(created.status).toBe(201);
    return (created.body as { id: string }).id;
  };

  const denyTo = async (channel: string, deny: bigint): Promise<void> => {
    const set = await asAna('PUT', `/api/v1/channels/${channel}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: deny.toString(),
    });
    expect(set.status).toBe(204);
  };

  beforeAll(async () => {
    const ana = await createUser();
    await register(ana);
    const luis = await createUser();
    asAna = actingAs(ana);
    asLuis = actingAs(luis);

    const created = (await asAna('POST', '/api/v1/guilds', { name: 'Con voz' })).body as {
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    };
    server = created.id;
    everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
    const general = created.channels.find((channel) => channel.type === 'text')?.id ?? '';
    lounge = await createChannel('voice', 'Charla');

    const invite = (await asAna('POST', `/api/v1/channels/${general}/invites`, {})).body as {
      code: string;
    };
    expect((await asLuis('POST', `/api/v1/invites/${invite.code}`)).status).toBe(200);
  }, 60_000);

  it('you write and read without being connected, with a text channel’s permissions', async () => {
    const sent = await asLuis('POST', `/api/v1/channels/${lounge}/messages`, {
      content: 'quien se apunta luego',
    });
    expect(sent.status).toBe(201);
    const message = sent.body as Message;
    expect(message.channelId).toBe(lounge);

    const read = await asAna('GET', `/api/v1/channels/${lounge}/messages?limit=10`);
    expect(read.status).toBe(200);
    expect((read.body as Message[]).map((m) => m.content)).toContain('quien se apunta luego');

    // The rest of a conversation, the same: reacting, typing, read state and pinning (the owner).
    expect(
      (
        await asAna(
          'PUT',
          `/api/v1/channels/${lounge}/messages/${message.id}/reactions/${encodeURIComponent('👍')}/@me`,
        )
      ).status,
    ).toBe(204);
    expect((await asLuis('POST', `/api/v1/channels/${lounge}/typing`)).status).toBe(204);
    expect(
      (await asAna('PUT', `/api/v1/channels/${lounge}/read-state`, { messageId: message.id }))
        .status,
    ).toBe(204);
    expect((await asAna('PUT', `/api/v1/channels/${lounge}/pins/${message.id}`)).status).toBe(204);
    const pinned = (await asLuis('GET', `/api/v1/channels/${lounge}/pins`)).body as Message[];
    expect(pinned.map((m) => m.id)).toContain(message.id);
  });

  it('without SEND_MESSAGES on the voice channel you can’t write, but you can still read', async () => {
    const quiet = await createChannel('voice', 'Escuchar');
    await asAna('POST', `/api/v1/channels/${quiet}/messages`, { content: 'solo leer' });
    await denyTo(quiet, SEND_MESSAGES);

    const sent = await asLuis('POST', `/api/v1/channels/${quiet}/messages`, {
      content: 'no debería salir',
    });
    expect(sent.status).toBe(403);
    expect((sent.body as { code: number }).code).toBe(4001);
    expect((await asLuis('POST', `/api/v1/channels/${quiet}/typing`)).status).toBe(403);

    const read = await asLuis('GET', `/api/v1/channels/${quiet}/messages?limit=10`);
    expect(read.status).toBe(200);
    expect((read.body as Message[]).map((m) => m.content)).toEqual(['solo leer']);
  });

  it('inherits what its category denies, like a text channel', async () => {
    const category = await createChannel('category', 'Silencio');
    await denyTo(category, SEND_MESSAGES);
    const inside = await createChannel('voice', 'Dentro', category);

    const sent = await asLuis('POST', `/api/v1/channels/${inside}/messages`, {
      content: 'tampoco',
    });
    expect(sent.status).toBe(403);
  });

  it('a private voice channel doesn’t exist for whoever can’t see it', async () => {
    const hidden = await createChannel('voice', 'Reservado');
    await denyTo(hidden, VIEW_CHANNEL);

    expect((await asLuis('GET', `/api/v1/channels/${hidden}/messages?limit=10`)).status).toBe(404);
    const sent = await asLuis('POST', `/api/v1/channels/${hidden}/messages`, {
      content: 'hola',
    });
    expect(sent.status).toBe(404);
    expect((sent.body as { code: number }).code).toBe(5002);
  });

  it('a category has no conversation, not even for the owner', async () => {
    const category = await createChannel('category', 'Carpeta');
    const sent = await asAna('POST', `/api/v1/channels/${category}/messages`, {
      content: 'aquí no',
    });
    expect(sent.status).toBe(404);
    expect((sent.body as { code: number }).code).toBe(5002);
    expect((await asAna('GET', `/api/v1/channels/${category}/messages?limit=10`)).status).toBe(404);
  });

  it('search finds what was written in a voice channel', async () => {
    await asLuis('POST', `/api/v1/channels/${lounge}/messages`, {
      content: 'contraseña del wifi zanahoria',
    });
    const found = await asLuis('GET', `/api/v1/guilds/${server}/messages/search?content=zanahoria`);
    expect(found.status).toBe(200);
    const messages = (found.body as { messages: Message[] }).messages;
    expect(messages.map((m) => m.channelId)).toContain(lounge);
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GatewayEvent, Opcode, type ReadyPayload } from '@klang/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * Friend and DM privacy in the gateway (Klang 0.0.28, R2 and R3; docs/03, "more profile and more
 * privacy"), against a real one (`dist`) freshly started, the API and Valkey:
 *
 * - a new DM from a stranger reaches the receiver with `requestSince` (its `CHANNEL_CREATE` and
 *   the `READY`), and the sender without it: the sender notices nothing;
 * - replying accepts it: the receiver's sessions get the `CHANNEL_UPDATE` with `null` **before**
 *   their own `MESSAGE_CREATE`, and the sender gets no `CHANNEL_UPDATE`;
 * - "Allow direct messages from server members" travels in `me.allowDms` and in
 *   `USER_GUILD_PRIVACY_UPDATE`, only to the person.
 *
 * Needs the infrastructure and the API running. It only creates its own people and DMs.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_REQUESTS');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
}

interface Person {
  readonly cookie: string;
  readonly id: string;
}

let gateway: ChildProcess | null = null;

async function start(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(PORT),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(PORT)}`,
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      if ((await fetch(`http://localhost:${String(PORT)}/health`)).ok) return child;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The gateway did not start.');
}

async function anonymous(): Promise<Person> {
  const response = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: ORIGIN,
    body: '{}',
  });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  return { cookie, id: me.id };
}

/** Creating servers requires a registered account (docs/00). */
async function registered(): Promise<Person> {
  const person = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: person.cookie },
    body: JSON.stringify({
      username: `r${suffix}`,
      displayName: 'Probador',
      email: `r${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!response.ok) throw new Error(`Could not register (HTTP ${String(response.status)}).`);
  return person;
}

async function call(
  person: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers:
      body === undefined
        ? { origin: ORIGIN.origin, cookie: person.cookie }
        : { ...ORIGIN, cookie: person.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
  };
}

class Client {
  readonly frames: Frame[] = [];
  private readonly socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);

  constructor() {
    this.socket.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }

  async waitFor(predicate: (frame: Frame) => boolean, what: string): Promise<Frame> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not arrive. Received: ${JSON.stringify(this.frames)}`);
  }
}

async function connect(person: Person): Promise<{ client: Client; ready: ReadyPayload }> {
  const token = (await call(person, 'POST', '/api/v1/gateway/ticket', {})).body?.[
    'token'
  ] as string;
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  const ready = await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return { client, ready: ready.d as ReadyPayload };
}

async function openDm(from: Person, to: Person): Promise<{ guildId: string; channelId: string }> {
  const opened = await call(from, 'POST', '/api/v1/users/@me/channels', { recipientIds: [to.id] });
  expect(opened.status).toBe(200);
  return {
    guildId: opened.body?.['guildId'] as string,
    channelId: opened.body?.['channelId'] as string,
  };
}

const write = (from: Person, channelId: string, content: string) =>
  call(from, 'POST', `/api/v1/channels/${channelId}/messages`, { content, nonce: content });

interface Conversation {
  guildId: string;
  channelId: string;
  requestSince?: string | null;
}

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

describe('message requests in the gateway', () => {
  it('only the receiver learns it, and replying accepts it before the reply arrives', async () => {
    const stranger = await anonymous();
    const receiver = await anonymous();
    const theirs = await connect(receiver);
    const mine = await connect(stranger);

    const dm = await openDm(stranger, receiver);
    // The receiver: the conversation with `requestSince`.
    const created = await theirs.client.waitFor(
      (frame) =>
        frame.t === GatewayEvent.CHANNEL_CREATE &&
        (frame.d as Conversation).channelId === dm.channelId,
      'the receiver’s CHANNEL_CREATE',
    );
    expect(typeof (created.d as Conversation).requestSince).toBe('string');
    // The sender: as always, without it.
    const ownCopy = await mine.client.waitFor(
      (frame) =>
        frame.t === GatewayEvent.CHANNEL_CREATE &&
        (frame.d as Conversation).channelId === dm.channelId,
      'the sender’s CHANNEL_CREATE',
    );
    expect(ownCopy.d).not.toHaveProperty('requestSince');

    expect((await write(stranger, dm.channelId, 'hola')).status).toBe(201);
    await theirs.client.waitFor(
      (frame) => frame.t === GatewayEvent.MESSAGE_CREATE,
      'the message, in the receiver’s session',
    );

    // A new session of the receiver: the READY brings it in their requests; the sender's, not.
    const again = await connect(receiver);
    const inReady = (again.ready.privateChannels as Conversation[]).find(
      (channel) => channel.channelId === dm.channelId,
    );
    expect(typeof inReady?.requestSince).toBe('string');
    const senderReady = await connect(stranger);
    expect(
      (senderReady.ready.privateChannels as Conversation[]).find(
        (channel) => channel.channelId === dm.channelId,
      ),
    ).not.toHaveProperty('requestSince');

    // Replying accepts it: CHANNEL_UPDATE with null, before the reply's MESSAGE_CREATE.
    expect((await write(receiver, dm.channelId, 'hola, ¿quién eres?')).status).toBe(201);
    await again.client.waitFor(
      (frame) =>
        frame.t === GatewayEvent.MESSAGE_CREATE &&
        (frame.d as { content: string }).content === 'hola, ¿quién eres?',
      'the reply',
    );
    const update = again.client.frames.findIndex(
      (frame) =>
        frame.t === GatewayEvent.CHANNEL_UPDATE &&
        (frame.d as Conversation).channelId === dm.channelId,
    );
    const reply = again.client.frames.findIndex(
      (frame) =>
        frame.t === GatewayEvent.MESSAGE_CREATE &&
        (frame.d as { content: string }).content === 'hola, ¿quién eres?',
    );
    expect(update).toBeGreaterThanOrEqual(0);
    expect(update).toBeLessThan(reply);
    expect((again.client.frames[update]?.d as Conversation).requestSince).toBeNull();

    // The sender: no CHANNEL_UPDATE about it, ever.
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const session of [mine, senderReady]) {
      expect(session.client.frames.some((frame) => frame.t === GatewayEvent.CHANNEL_UPDATE)).toBe(
        false,
      );
    }

    for (const session of [theirs, mine, again, senderReady]) session.client.close();
  }, 30_000);

  it('“Allow direct messages” per server: in `me` and to the person’s sessions only', async () => {
    const owner = await registered();
    const member = await anonymous();
    const server = await call(owner, 'POST', '/api/v1/guilds', { name: 'Privacidad' });
    const guildId = server.body?.['id'] as string;
    const channel = (server.body as { channels: { id: string }[] }).channels[0]?.id ?? '';
    const invite = await call(owner, 'POST', `/api/v1/channels/${channel}/invites`, {});
    expect(
      (await call(member, 'POST', `/api/v1/invites/${invite.body?.['code'] as string}`)).status,
    ).toBe(200);

    const watching = await connect(member);
    const ownerSession = await connect(owner);
    const meIn = (ready: ReadyPayload) =>
      (ready.guilds as { id: string; me: { allowDms?: boolean } }[]).find(
        (guild) => guild.id === guildId,
      )?.me;
    // Allowed is what a missing one means: nothing travels for it.
    expect(meIn(watching.ready)?.allowDms).toBeUndefined();

    expect(
      (
        await call(member, 'PUT', `/api/v1/users/@me/guilds/${guildId}/privacy`, {
          allowDms: false,
        })
      ).status,
    ).toBe(200);
    const change = await watching.client.waitFor(
      (frame) => frame.t === GatewayEvent.USER_GUILD_PRIVACY_UPDATE,
      'the USER_GUILD_PRIVACY_UPDATE',
    );
    expect(change.d).toEqual({ guildId, allowDms: false });

    const fresh = await connect(member);
    expect(meIn(fresh.ready)?.allowDms).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      ownerSession.client.frames.some(
        (frame) => frame.t === GatewayEvent.USER_GUILD_PRIVACY_UPDATE,
      ),
    ).toBe(false);

    for (const session of [watching, ownerSession, fresh]) session.client.close();
  }, 30_000);
});

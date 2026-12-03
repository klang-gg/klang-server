import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GatewayEvent, Opcode } from '@klang/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * Leaving a group and closing a DM, against a real gateway (`dist`) freshly started, the
 * API and Valkey (docs/03, channels and closing a DM):
 *
 * - Whoever leaves a group gets their `CHANNEL_DELETE` also with a **cold** permission
 *   cache (the group with no activity on this instance). Before, the fanout passed it
 *   through the channel's visibility filter, whoever leaves is no longer a member and it
 *   was dropped: it only arrived if the cache still remembered they could see it. And
 *   afterwards nothing from the group reaches them anymore.
 * - Rejoining right away: messages reach them again.
 * - A closed DM doesn't show up in the `READY`, and comes back with a `CHANNEL_CREATE`
 *   **before** the `MESSAGE_CREATE` that reopens it, to a session that was already
 *   connected and to a new one.
 *
 * Needs the infrastructure and the API running, like friends.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_CONVERSACIONES');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
}

interface Person {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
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
    username: string;
  };
  return { cookie, id: me.id, username: me.username };
}

async function call(
  person: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: person.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? null : JSON.parse(text)) as Record<string, unknown> | null,
  };
}

async function ticket(person: Person): Promise<string> {
  const response = await call(person, 'POST', '/api/v1/gateway/ticket', {});
  return response.body?.['token'] as string;
}

async function becomeFriends(a: Person, b: Person): Promise<void> {
  await call(a, 'POST', '/api/v1/users/@me/relationships', { username: b.username });
  const accepted = await call(b, 'PUT', `/api/v1/users/@me/relationships/${a.id}`, {
    type: 'friend',
  });
  expect(accepted.status).toBeLessThan(300);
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

async function connect(person: Person): Promise<Client> {
  const token = await ticket(person);
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

const forChannel =
  (event: string, channelId: string) =>
  (frame: Frame): boolean =>
    frame.t === event && (frame.d as { channelId?: unknown }).channelId === channelId;

const messageWith =
  (content: string) =>
  (frame: Frame): boolean =>
    frame.t === GatewayEvent.MESSAGE_CREATE &&
    (frame.d as { content?: unknown }).content === content;

const waitABit = () => new Promise((resolve) => setTimeout(resolve, 500));

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

describe('leaving a group', () => {
  it('with a cold cache, the CHANNEL_DELETE arrives and then nothing else from the group', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const marta = await anonymous();
    await becomeFriends(ana, luis);
    await becomeFriends(ana, marta);

    const group = await call(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id, marta.id],
      name: 'Los del jueves',
    });
    const channelId = group.body?.['channelId'] as string;
    const guildId = group.body?.['guildId'] as string;

    // Nobody has written in the group on this instance: the permission cache is cold.
    const luisClient = await connect(luis);
    const anaClient = await connect(ana);

    expect(
      (await call(luis, 'DELETE', `/api/v1/channels/${channelId}/recipients/${luis.id}`)).status,
    ).toBe(204);
    const removal = await luisClient.waitFor(
      forChannel(GatewayEvent.CHANNEL_DELETE, channelId),
      "Luis's CHANNEL_DELETE",
    );
    expect(removal.d).toEqual({ guildId, channelId });

    // Nothing from the group reaches him anymore, even if Ana writes and is connected right here.
    expect(
      (await call(ana, 'POST', `/api/v1/channels/${channelId}/messages`, { content: 'sin Luis' }))
        .status,
    ).toBe(201);
    await anaClient.waitFor(messageWith('sin Luis'), "the message in Ana's tab");
    await waitABit();
    expect(luisClient.frames.some(messageWith('sin Luis'))).toBe(false);

    // If he comes back right away (within the cache's five minutes), everything reaches him again.
    expect(
      (await call(ana, 'PUT', `/api/v1/channels/${channelId}/recipients/${luis.id}`, {})).status,
    ).toBe(200);
    await luisClient.waitFor(forChannel(GatewayEvent.CHANNEL_CREATE, channelId), "Luis's join");
    // The guild subscription comes after the join: wait for the gateway to have it.
    await waitABit();
    await call(ana, 'POST', `/api/v1/channels/${channelId}/messages`, { content: 'con Luis' });
    await luisClient.waitFor(messageWith('con Luis'), 'the message on coming back');

    for (const client of [anaClient, luisClient]) client.close();
  });
});

describe('closing a DM', () => {
  it('does not show up in the READY and comes back before the message that reopens it', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const dm = await call(ana, 'POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] });
    const channelId = dm.body?.['channelId'] as string;
    await call(luis, 'POST', `/api/v1/channels/${channelId}/messages`, { content: 'hola' });

    // A session already connected receives the close (`closed`) and keeps listening to the guild.
    const before = await connect(ana);
    expect((await call(ana, 'DELETE', `/api/v1/channels/${channelId}`)).status).toBe(204);
    const closing = await before.waitFor(
      forChannel(GatewayEvent.CHANNEL_DELETE, channelId),
      'the close in the open session',
    );
    expect((closing.d as { closed?: unknown }).closed).toBe(true);

    // A new session doesn't get it in the READY.
    const after = await connect(ana);
    const ready = after.frames.find((frame) => frame.t === GatewayEvent.READY);
    const privateChannels = (ready?.d as { privateChannels: { channelId: string }[] })
      .privateChannels;
    expect(privateChannels.some((channel) => channel.channelId === channelId)).toBe(false);

    // Luis writes: both get the join and, right behind it, the message.
    await call(luis, 'POST', `/api/v1/channels/${channelId}/messages`, { content: '¿estás?' });
    for (const session of [before, after]) {
      const message = await session.waitFor(messageWith('¿estás?'), 'the message that reopens it');
      const join = session.frames.findIndex(forChannel(GatewayEvent.CHANNEL_CREATE, channelId));
      expect(join).toBeGreaterThanOrEqual(0);
      expect(join).toBeLessThan(session.frames.indexOf(message));
    }

    for (const client of [before, after]) client.close();
  });
});

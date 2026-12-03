import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GatewayEvent, Opcode, type ReadyPayload } from '@klang/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * Pinning conversations in the gateway (docs/03, pinned conversations), against a real
 * one (`dist`) freshly started, the API and Valkey: the `READY` brings your pinned DMs, the
 * most recently pinned first, and nothing from someone else's; pinning and unpinning from
 * the API reaches your other connected sessions (`USER_CONVERSATION_PIN_UPDATE`) and nobody
 * else; and a closed DM no longer shows as pinned.
 *
 * Needs the infrastructure and the API running. It only creates its own people and DMs.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_FIJADAS');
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

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

describe('pinned conversations in the gateway', () => {
  it('the READY brings yours, the latest first, and changes reach your sessions', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const eva = await anonymous();
    const withLuis = await openDm(ana, luis);
    const withEva = await openDm(ana, eva);

    const first = await call(ana, 'PUT', `/api/v1/users/@me/guilds/${withLuis.guildId}/pin`);
    expect(first.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await call(ana, 'PUT', `/api/v1/users/@me/guilds/${withEva.guildId}/pin`);
    expect(second.status).toBe(200);

    const { client, ready } = await connect(ana);
    expect(ready.pinnedConversations).toEqual([
      { guildId: withEva.guildId, pinnedAt: second.body?.['pinnedAt'] },
      { guildId: withLuis.guildId, pinnedAt: first.body?.['pinnedAt'] },
    ]);
    // And both are still in their conversations, as always.
    const privateChannels = ready.privateChannels as { guildId: string }[];
    expect(privateChannels.map((c) => c.guildId)).toEqual(
      expect.arrayContaining([withLuis.guildId, withEva.guildId]),
    );

    // None of this reaches Luis: the pin is Ana's.
    const luisConn = await connect(luis);
    expect(luisConn.ready.pinnedConversations).toEqual([]);

    // Unpinning from another session reaches this one right away.
    expect(
      (await call(ana, 'DELETE', `/api/v1/users/@me/guilds/${withLuis.guildId}/pin`)).status,
    ).toBe(204);
    const change = await client.waitFor(
      (frame) => frame.t === GatewayEvent.USER_CONVERSATION_PIN_UPDATE,
      'the USER_CONVERSATION_PIN_UPDATE',
    );
    expect(change.d).toEqual({ guildId: withLuis.guildId, pinnedAt: null });
    // It doesn't reach the other person in the DM.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      luisConn.client.frames.some((f) => f.t === GatewayEvent.USER_CONVERSATION_PIN_UPDATE),
    ).toBe(false);

    // Closing the pinned DM unpins it: the next READY no longer brings it.
    expect((await call(ana, 'DELETE', `/api/v1/channels/${withEva.channelId}`)).status).toBe(204);
    const another = await connect(ana);
    expect(another.ready.pinnedConversations).toEqual([]);

    client.close();
    luisConn.client.close();
    another.client.close();
  });
});

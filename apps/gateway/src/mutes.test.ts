import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { eq, schema } from '@klang/db';
import { GatewayEvent, Opcode, type ReadyPayload } from '@klang/protocol';
import { MUTE_FOREVER, generate } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * Muting in the gateway (docs/03, muting), against a real one (`dist`) freshly
 * started, the API and Valkey: the `READY` brings what you have muted (servers, DMs and
 * groups by their guild, and channels), without the expired ones and with "forever" as
 * `until: null`; and muting from the API reaches your other connected sessions
 * (`USER_MUTE_UPDATE`).
 *
 * The server and its channel are put in Postgres by hand (an anonymous account can't
 * create them through the API) and deleted at the end. Needs the infrastructure and the
 * API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_SILENCIOS');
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
const created: bigint[] = [];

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
    headers: { ...ORIGIN, cookie: person.cookie },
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

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  for (const id of created) await db.delete(schema.guilds).where(eq(schema.guilds.id, id));
});

describe('mutes in the READY', () => {
  it('brings what is muted, without the expired ones, and "forever" as until null', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const opened = await call(ana, 'POST', '/api/v1/users/@me/channels', {
      recipientIds: [luis.id],
    });
    const dmGuild = opened.body?.['guildId'] as string;
    const set = await call(ana, 'PUT', `/api/v1/users/@me/guilds/${dmGuild}/mute`, {
      durationSeconds: 3600,
    });
    expect(set.status).toBe(200);

    // A server with two channels: one muted forever and another with the mute expired.
    const server = generate();
    const muted = generate();
    const expired = generate();
    created.push(server);
    await db
      .insert(schema.guilds)
      .values({ id: server, type: 'server', name: 'Silencios', ownerId: BigInt(ana.id) });
    await db.insert(schema.guildMembers).values({
      guildId: server,
      userId: BigInt(ana.id),
      // Already expired: it doesn't travel.
      mutedUntil: new Date(Date.now() - 60_000),
    });
    await db.insert(schema.channels).values([
      { id: muted, guildId: server, type: 'text', name: 'ruido', position: 0 },
      { id: expired, guildId: server, type: 'text', name: 'otro', position: 1 },
    ]);
    await db.insert(schema.readStates).values([
      { userId: BigInt(ana.id), channelId: muted, mutedUntil: MUTE_FOREVER },
      { userId: BigInt(ana.id), channelId: expired, mutedUntil: new Date(Date.now() - 1) },
    ]);

    const { client, ready } = await connect(ana);
    expect(ready.mutes).toHaveLength(2);
    expect(ready.mutes).toContainEqual({
      scope: 'guild',
      id: dmGuild,
      until: set.body?.['until'],
    });
    expect(ready.mutes).toContainEqual({
      scope: 'channel',
      id: muted.toString(),
      until: null,
    });
    // Muted channels stay in the read states, as always.
    expect(
      (ready.readStates as { channelId: string }[]).some(
        (state) => state.channelId === muted.toString(),
      ),
    ).toBe(true);

    // None of this reaches Luis: the mute is Ana's.
    const luisConn = await connect(luis);
    expect(luisConn.ready.mutes).toEqual([]);

    // And removing it from another session reaches this one right away.
    expect((await call(ana, 'DELETE', `/api/v1/users/@me/guilds/${dmGuild}/mute`)).status).toBe(
      204,
    );
    const change = await client.waitFor(
      (frame) => frame.t === GatewayEvent.USER_MUTE_UPDATE,
      'the USER_MUTE_UPDATE',
    );
    expect(change.d).toEqual({ scope: 'guild', id: dmGuild, muted: false, until: null });
    // It doesn't reach the other person in the DM.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(luisConn.client.frames.some((f) => f.t === GatewayEvent.USER_MUTE_UPDATE)).toBe(false);

    client.close();
    luisConn.client.close();
  });
});

describe('notification levels and muted categories (Klang 0.0.24)', () => {
  it('the READY brings the levels that are not the default and the muted categories', async () => {
    const ana = await anonymous();
    const loud = generate();
    const quiet = generate();
    const usual = generate();
    const category = generate();
    created.push(loud, quiet, usual);
    await db.insert(schema.guilds).values([
      { id: loud, type: 'server', name: 'Todo', ownerId: BigInt(ana.id) },
      { id: quiet, type: 'server', name: 'Nada', ownerId: BigInt(ana.id) },
      { id: usual, type: 'server', name: 'Menciones', ownerId: BigInt(ana.id) },
    ]);
    await db.insert(schema.guildMembers).values([
      { guildId: loud, userId: BigInt(ana.id), notificationLevel: 'all' },
      { guildId: quiet, userId: BigInt(ana.id), notificationLevel: 'nothing' },
      { guildId: usual, userId: BigInt(ana.id) },
    ]);
    await db
      .insert(schema.channels)
      .values({ id: category, guildId: loud, type: 'category', name: 'Cosas', position: 0 });
    await db
      .insert(schema.readStates)
      .values({ userId: BigInt(ana.id), channelId: category, mutedUntil: MUTE_FOREVER });

    const { client, ready } = await connect(ana);
    expect(ready.notificationLevels).toHaveLength(2);
    expect(ready.notificationLevels).toContainEqual({ guildId: loud.toString(), level: 'all' });
    expect(ready.notificationLevels).toContainEqual({
      guildId: quiet.toString(),
      level: 'nothing',
    });
    expect(ready.mutes).toContainEqual({ scope: 'channel', id: category.toString(), until: null });

    // Changing it from another session reaches this one right away, as it ended up.
    const set = await call(
      ana,
      'PUT',
      `/api/v1/users/@me/guilds/${usual.toString()}/notification-level`,
      {
        level: 'nothing',
      },
    );
    expect(set.status).toBe(200);
    const change = await client.waitFor(
      (frame) => frame.t === GatewayEvent.USER_NOTIFICATION_LEVEL_UPDATE,
      'the USER_NOTIFICATION_LEVEL_UPDATE',
    );
    expect(change.d).toEqual({ guildId: usual.toString(), level: 'nothing' });
    client.close();

    // Back to "only mentions": it no longer travels in the next READY.
    await call(ana, 'PUT', `/api/v1/users/@me/guilds/${loud.toString()}/notification-level`, {
      level: 'mentions',
    });
    const again = await connect(ana);
    expect(again.ready.notificationLevels).toEqual(
      expect.arrayContaining([
        { guildId: quiet.toString(), level: 'nothing' },
        { guildId: usual.toString(), level: 'nothing' },
      ]),
    );
    expect(again.ready.notificationLevels).toHaveLength(2);
    again.client.close();
  });
});

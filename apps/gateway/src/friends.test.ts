import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GatewayEvent, Opcode } from '@klang/protocol';
import { presenceKey } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getTestPort } from './testing/ports.js';

/**
 * Presence to friends (docs/03, presence for friends), against a real gateway
 * (`dist`), the API and Valkey:
 *
 * - A friend you share nothing with receives the presence and the game through their own
 *   channel, with empty `guildIds`; someone who isn't a friend, nothing.
 * - Invisible shows as offline and with no game, through there too.
 * - When the friendship is accepted, the current game arrives without waiting for a change.
 * - A friend's `PRESENCE_UPDATE` through your channel doesn't change your status.
 *
 * Needs the infrastructure and the API running, like activity.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_AMIGOS');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
}

interface Presence {
  userId: string;
  status: string;
  guildIds: string[];
  activity: { name: string } | null;
}

let gateway: ChildProcess | null = null;
const valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');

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

async function anonymous(): Promise<{ cookie: string; id: string; username: string }> {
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

async function ticket(cookie: string): Promise<string> {
  const response = await fetch(`${API}/api/v1/gateway/ticket`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie },
    body: '{}',
  });
  return ((await response.json()) as { token: string }).token;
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

async function connect(token: string): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

const presence =
  (userId: string, matches: (p: Presence) => boolean) =>
  (frame: Frame): boolean =>
    frame.t === GatewayEvent.PRESENCE_UPDATE &&
    (frame.d as Presence).userId === userId &&
    matches(frame.d as Presence);

const playing = (name: string) => (p: Presence) => p.activity?.name === name;

const waitABit = () => new Promise((resolve) => setTimeout(resolve, 400));

/** Ana sends Luis a friend request and Luis accepts it. No DM or server: they share no guild. */
async function becomeFriends(
  ana: { cookie: string; id: string },
  luis: { cookie: string; username: string },
): Promise<void> {
  await fetch(`${API}/api/v1/users/@me/relationships`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: ana.cookie },
    body: JSON.stringify({ username: luis.username }),
  });
  const accepted = await fetch(`${API}/api/v1/users/@me/relationships/${ana.id}`, {
    method: 'PUT',
    headers: { ...ORIGIN, cookie: luis.cookie },
    body: JSON.stringify({ type: 'friend' }),
  });
  expect(accepted.ok).toBe(true);
}

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await valkey.quit();
});

describe('presence to friends', () => {
  it('arrives through their channel without sharing any guild, and not to non-friends', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const carlos = await anonymous();
    await becomeFriends(ana, luis);

    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));
    const carlosClient = await connect(await ticket(carlos.cookie));

    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Hades', gameId: null, startedAt: Date.now() - 60_000 } },
    });
    const arrived = await luisClient.waitFor(presence(ana.id, playing('Hades')), "Ana's game");
    expect((arrived.d as Presence).status).toBe('online');
    // Without Ana's servers: Luis belongs to none of them.
    expect((arrived.d as Presence).guildIds).toEqual([]);

    // Invisible: offline and with no game, for her friend too.
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'invisible' } });
    await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'offline' && p.activity === null),
      'Ana showing as offline',
    );

    await waitABit();
    expect(
      carlosClient.frames.some(
        (frame) =>
          frame.t === GatewayEvent.PRESENCE_UPDATE && (frame.d as Presence).userId === ana.id,
      ),
    ).toBe(false);

    for (const client of [anaClient, luisClient, carlosClient]) client.close();
  });

  it('when they become friends the current game arrives', async () => {
    const ana = await anonymous();
    const luis = await anonymous();

    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));
    anaClient.send({
      op: Opcode.PRESENCE_UPDATE,
      d: { activity: { name: 'Celeste', gameId: null, startedAt: Date.now() - 60_000 } },
    });
    // They aren't friends yet: Ana's game doesn't reach Luis.
    await waitABit();
    expect(luisClient.frames.some(presence(ana.id, () => true))).toBe(false);

    await becomeFriends(ana, luis);
    const arrived = await luisClient.waitFor(
      presence(ana.id, playing('Celeste')),
      "Ana's game on accepting",
    );
    expect((arrived.d as Presence).guildIds).toEqual([]);
    // And the other way round: Ana sees Luis is online, with no game.
    await anaClient.waitFor(
      presence(luis.id, (p) => p.status === 'online' && p.activity === null),
      "Luis's presence on accepting",
    );

    for (const client of [anaClient, luisClient]) client.close();
  });

  it("a friend's presence through your channel doesn't change your status", async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    await becomeFriends(ana, luis);

    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'dnd' } });
    await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'dnd'),
      'Ana on do not disturb',
    );

    // Luis's heartbeat writes his status again: had it taken Ana's, it would say dnd.
    luisClient.send({ op: Opcode.HEARTBEAT, d: null });
    await luisClient.waitFor((frame) => frame.op === Opcode.HEARTBEAT_ACK, 'the heartbeat ACK');
    await waitABit();
    expect(await valkey.hget(presenceKey(luis.id), 'status')).toBe('online');

    for (const client of [anaClient, luisClient]) client.close();
  });
});

describe('presence through servers, DMs and groups', () => {
  it('each one gets only their own in guildIds, not what else the person is in', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const carlos = await anonymous();
    // Ana has a DM with Luis and another with Carlos: two "guilds" they don't share.
    const dm = async (withUser: string): Promise<string> => {
      const response = await fetch(`${API}/api/v1/users/@me/channels`, {
        method: 'POST',
        headers: { ...ORIGIN, cookie: ana.cookie },
        body: JSON.stringify({ recipientIds: [withUser] }),
      });
      return ((await response.json()) as { guildId: string }).guildId;
    };
    const withLuis = await dm(luis.id);
    await dm(carlos.id);

    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'idle' } });
    const arrived = await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'idle'),
      'Ana being idle',
    );
    // Only the DM they share: Carlos's is none of Luis's business.
    expect((arrived.d as Presence).guildIds).toEqual([withLuis]);

    for (const client of [anaClient, luisClient]) client.close();
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { schema } from '@klang/db';
import { CloseCode, GatewayEvent, Opcode } from '@klang/protocol';
import { generate } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * The status each person chooses (op 3) and closing the other sessions on a password
 * change, against a real gateway (`dist`), the API and Valkey:
 *
 * - The chosen one is stored in Postgres (it shows up in the next READY), others see the
 *   effective one (invisible is "offline") and their other tabs, the chosen one.
 * - The heartbeat of a tab that didn't change it doesn't put back the previous one.
 * - `SESSIONS_REVOKED` closes with 4012 the connections of the other sessions, all of
 *   them (password reset) or only some (closing them in Settings › Security).
 *
 * Needs the infrastructure and the API running, like resume.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_ESTADO');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  d?: unknown;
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

async function anonymous(): Promise<{ cookie: string; id: string }> {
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
  closeCode: number | null = null;
  private readonly socket = new WebSocket(`ws://localhost:${String(PORT)}/?v=1&encoding=json`);

  constructor() {
    this.socket.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String((event as { data: unknown }).data)) as Frame);
    });
    this.socket.addEventListener('close', (event) => {
      this.closeCode = (event as { code: number }).code;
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

  async waitForClose(): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (this.closeCode !== null) return this.closeCode;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('It did not close.');
  }
}

/** Connects with a ticket already made and waits for the READY. */
async function connect(token: string): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

const presenceOf =
  (userId: string, status: string) =>
  (frame: Frame): boolean =>
    frame.t === GatewayEvent.PRESENCE_UPDATE &&
    (frame.d as { userId: string; status: string }).userId === userId &&
    (frame.d as { status: string }).status === status;

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await valkey.quit();
});

describe('the names up to 0.0.20, gone in 0.0.21', () => {
  it('the session goes only under its English key, and the READY carries no Spanish name', async () => {
    const ana = await anonymous();
    await fetch(`${API}/api/v1/guilds`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ name: 'Sin alias' }),
    });
    const client = await connect(await ticket(ana.cookie));
    try {
      expect(await valkey.scard(`presence:sessions:${ana.id}`)).toBe(1);
      expect(await valkey.exists(`presence:sesiones:${ana.id}`)).toBe(0);
      const ready = JSON.stringify(client.frames.find((f) => f.t === GatewayEvent.READY)?.d);
      expect(ready).toContain('"guilds"');
      // The keys 0.0.20 added to READY (`overture.numero`, the subscription's, a warning's).
      expect(ready).not.toMatch(
        /"(numero|producto|intervalo|hasta|desde|comprado|regalo|cambioPendiente|tierPorOtraVia|suscripcion|servidores|disponible|recurrida)":/,
      );
    } finally {
      client.close();
    }
  });
});

describe('the status you choose', () => {
  it('is stored, others see the effective one and your other tabs the chosen one', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const luisUser = (await (
      await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: luis.cookie } })
    ).json()) as { username: string };
    // Friends and with a DM: that is the shared guild the presence travels through.
    await fetch(`${API}/api/v1/users/@me/relationships`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ username: luisUser.username }),
    });
    await fetch(`${API}/api/v1/users/@me/relationships/${ana.id}`, {
      method: 'PUT',
      headers: { ...ORIGIN, cookie: luis.cookie },
      body: JSON.stringify({ type: 'friend' }),
    });
    await fetch(`${API}/api/v1/users/@me/channels`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ recipientIds: [luis.id] }),
    });

    const ana1 = await connect(await ticket(ana.cookie));
    const ana2 = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    ana1.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'dnd' } });
    await luisClient.waitFor(presenceOf(ana.id, 'dnd'), "Ana's do not disturb to Luis");

    ana1.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'invisible' } });
    // Luis sees her offline; her other tab, invisible.
    await luisClient.waitFor(presenceOf(ana.id, 'offline'), 'Ana offline for Luis');
    await ana2.waitFor(presenceOf(ana.id, 'invisible'), 'Ana invisible in her other tab');
    expect(luisClient.frames.some(presenceOf(ana.id, 'invisible'))).toBe(false);

    // The other tab's heartbeat doesn't put her back on "Do not disturb".
    ana2.send({ op: Opcode.HEARTBEAT, d: null });
    await ana2.waitFor((frame) => frame.op === Opcode.HEARTBEAT_ACK, 'the heartbeat ACK');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await valkey.hget(`presence:${ana.id}`, 'status')).toBe('invisible');

    // Stored: a new connection starts invisible, and the API says so too.
    const ana3 = await connect(await ticket(ana.cookie));
    const ready = ana3.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { user: { status: string } }).user.status).toBe('invisible');
    const me = (await (
      await fetch(`${API}/api/v1/users/@me`, { headers: { cookie: ana.cookie } })
    ).json()) as { status: string };
    expect(me.status).toBe('invisible');

    for (const client of [ana1, ana2, ana3, luisClient]) client.close();
  });
});

/**
 * Another Better Auth session of the same person (another device), as a real row: since
 * 0.0.22 the gateway checks, on redeeming a ticket, that its session exists (account-check.ts).
 * It goes with the account when the test data is cleaned (`ON DELETE CASCADE`).
 */
async function otherSession(userId: string): Promise<string> {
  const id = generate();
  await db.insert(schema.sessions).values({
    id,
    userId: BigInt(userId),
    token: `test-${id.toString()}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return id.toString();
}

describe('closing sessions', () => {
  it('closes with 4012 the connections of other sessions and leaves the one that stays', async () => {
    const ana = await anonymous();
    const session = (await (
      await fetch(`${API}/api/auth/get-session`, { headers: { cookie: ana.cookie } })
    ).json()) as { session: { id: string } };

    const staying = await connect(await ticket(ana.cookie));
    // Another Better Auth session of the same person (another device), with its ticket.
    const token = `test-${String(Date.now())}`;
    await valkey.set(`gw:ticket:${token}`, `${ana.id}:${await otherSession(ana.id)}`, 'EX', 30);
    const leaving = await connect(token);

    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({
        event: GatewayEvent.SESSIONS_REVOKED,
        data: { keepSessionId: session.session.id },
      }),
    );

    expect(await leaving.waitForClose()).toBe(CloseCode.SESSION_REVOKED);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(staying.closeCode).toBeNull();
    // And the event doesn't reach the client: it is for the gateway. The one that stays gets
    // `SESSIONS_UPDATE` instead, empty, so its open list of sessions is fetched again (0.0.23).
    expect(staying.frames.some((frame) => frame.t === GatewayEvent.SESSIONS_REVOKED)).toBe(false);
    const update = staying.frames.find((frame) => frame.t === GatewayEvent.SESSIONS_UPDATE);
    expect(update?.d).toEqual({});
    staying.close();
  });
  it('with keepSessionId null closes all of them, also the one that would have stayed', async () => {
    const ana = await anonymous();
    const one = await connect(await ticket(ana.cookie));
    const token = `test-all-${String(Date.now())}`;
    await valkey.set(`gw:ticket:${token}`, `${ana.id}:${await otherSession(ana.id)}`, 'EX', 30);
    const other = await connect(token);

    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({ event: GatewayEvent.SESSIONS_REVOKED, data: { keepSessionId: null } }),
    );

    expect(await one.waitForClose()).toBe(CloseCode.SESSION_REVOKED);
    expect(await other.waitForClose()).toBe(CloseCode.SESSION_REVOKED);
  });

  it('with sessionIds closes only the connections of those sessions', async () => {
    const ana = await anonymous();
    const fromThisOne = await connect(await ticket(ana.cookie));
    const token = `test-one-${String(Date.now())}`;
    const seven = await otherSession(ana.id);
    await valkey.set(`gw:ticket:${token}`, `${ana.id}:${seven}`, 'EX', 30);
    const fromSeven = await connect(token);

    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({ event: GatewayEvent.SESSIONS_REVOKED, data: { sessionIds: [seven] } }),
    );

    expect(await fromSeven.waitForClose()).toBe(CloseCode.SESSION_REVOKED);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fromThisOne.closeCode).toBeNull();
    expect(fromThisOne.frames.some((frame) => frame.t === GatewayEvent.SESSIONS_UPDATE)).toBe(true);
    // The closed one never gets it: it's closed instead.
    expect(fromSeven.frames.some((frame) => frame.t === GatewayEvent.SESSIONS_UPDATE)).toBe(false);
    fromThisOne.close();
  });

  it('a new sign-in tells the sessions already open (SESSIONS_UPDATE)', async () => {
    const ana = await anonymous();
    const open = await connect(await ticket(ana.cookie));
    // As the API publishes it when Better Auth creates a session (auth.ts).
    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({ event: GatewayEvent.SESSIONS_UPDATE, data: {} }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    const update = open.frames.find((frame) => frame.t === GatewayEvent.SESSIONS_UPDATE);
    expect(update?.d).toEqual({});
    expect(open.closeCode).toBeNull();
    open.close();
  });
});

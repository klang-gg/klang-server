import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { eq, schema } from '@klang/db';
import { GatewayEvent, Opcode } from '@klang/protocol';
import { presenceKey, type CustomStatus } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { customStatusInUserUpdate } from './custom-status.js';
import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * The custom status (Klang 0.0.28, P1; docs/03, "More profile"), against a real gateway (`dist`),
 * the API and Valkey: set through the API, it reaches whoever sees you in a `PRESENCE_UPDATE`
 * (once, however many tabs you have) and in their `READY` and members pages; never while you're
 * offline or invisible; your own tabs always see it; and when it expires the gateway clears it in
 * Postgres and announces it, with no client doing anything.
 *
 * Needs the infrastructure and the API running, like activity.test.ts.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_CUSTOM_STATUS');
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
  customStatus?: CustomStatus | null;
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

  forget(): void {
    this.frames.length = 0;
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

const withText = (text: string) => (p: Presence) => p.customStatus?.text === text;
const withoutStatus = (p: Presence) => p.customStatus === null;

const waitABit = () => new Promise((resolve) => setTimeout(resolve, 400));

/** Ana and Luis, friends and with a DM, which is the guild the presence travels through. */
async function pair() {
  const ana = await anonymous();
  const luis = await anonymous();
  await fetch(`${API}/api/v1/users/@me/relationships`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: ana.cookie },
    body: JSON.stringify({ username: luis.username }),
  });
  await fetch(`${API}/api/v1/users/@me/relationships/${ana.id}`, {
    method: 'PUT',
    headers: { ...ORIGIN, cookie: luis.cookie },
    body: JSON.stringify({ type: 'friend' }),
  });
  const dm = (await (
    await fetch(`${API}/api/v1/users/@me/channels`, {
      method: 'POST',
      headers: { ...ORIGIN, cookie: ana.cookie },
      body: JSON.stringify({ recipientIds: [luis.id] }),
    })
  ).json()) as { guildId: string };
  return { ana, luis, dm };
}

function setStatus(cookie: string, customStatus: unknown): Promise<Response> {
  return fetch(`${API}/api/v1/users/@me`, {
    method: 'PATCH',
    headers: { ...ORIGIN, cookie },
    body: JSON.stringify({ customStatus }),
  });
}

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await valkey.quit();
});

describe('customStatusInUserUpdate', () => {
  it('only when the event carries it, and well formed', () => {
    expect(customStatusInUserUpdate({ id: '1' })).toBeUndefined();
    expect(customStatusInUserUpdate({ id: '1', customStatus: null })).toBeNull();
    expect(
      customStatusInUserUpdate({
        id: '1',
        customStatus: { text: 'Hi', emoji: null, expiresAt: null },
      }),
    ).toEqual({ text: 'Hi', emoji: null, expiresAt: null });
    expect(customStatusInUserUpdate({ id: '1', customStatus: { text: 3 } })).toBeUndefined();
    expect(customStatusInUserUpdate(null)).toBeUndefined();
  });
});

describe('the custom status', () => {
  it('reaches whoever sees you once, your other tabs, the READY and the members pages', async () => {
    const { ana, luis, dm } = await pair();
    const anaTab = await connect(await ticket(ana.cookie));
    const anaOtherTab = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));

    expect(
      (await setStatus(ana.cookie, { text: 'On holiday', emoji: { name: '🏖️' }, expiresIn: '1h' }))
        .status,
    ).toBe(200);

    const arrived = await luisClient.waitFor(
      presence(ana.id, withText('On holiday')),
      "Ana's status to Luis",
    );
    expect((arrived.d as Presence).status).toBe('online');
    expect((arrived.d as Presence).customStatus).toMatchObject({
      text: 'On holiday',
      emoji: { name: '🏖️' },
    });
    // Two tabs of Ana's, but one announcement: one through the DM and one through the friend.
    await waitABit();
    const toLuis = luisClient.frames.filter(presence(ana.id, withText('On holiday')));
    expect(toLuis.map((frame) => (frame.d as Presence).guildIds)).toEqual(
      expect.arrayContaining([[dm.guildId], []]),
    );
    expect(toLuis).toHaveLength(2);

    // Her other tab: her USER_UPDATE (from the API) and her own presence with it.
    await anaOtherTab.waitFor(
      (frame) =>
        frame.t === GatewayEvent.USER_UPDATE &&
        (frame.d as { customStatus?: CustomStatus | null }).customStatus?.text === 'On holiday',
      'her USER_UPDATE',
    );
    await anaOtherTab.waitFor(presence(ana.id, withText('On holiday')), 'her own presence');

    // In a new READY of Luis's and in the DM's members page.
    const luisAgain = await connect(await ticket(luis.cookie));
    const ready = luisAgain.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { customStatuses?: unknown[] }).customStatuses).toEqual([
      expect.objectContaining({ userId: ana.id, text: 'On holiday' }),
    ]);
    // And Ana's own READY carries hers in her user, not in the list.
    const anaAgain = await connect(await ticket(ana.cookie));
    const anaReady = anaAgain.frames.find((frame) => frame.t === GatewayEvent.READY)?.d as {
      user: { customStatus?: CustomStatus | null };
      customStatuses?: { userId: string }[];
    };
    expect(anaReady.user.customStatus?.text).toBe('On holiday');
    expect(anaReady.customStatuses?.some((entry) => entry.userId === ana.id)).toBe(false);

    luisAgain.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId: dm.guildId, nonce: 'cs' } });
    const page = await luisAgain.waitFor(
      (frame) => frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK,
      'the members page',
    );
    expect((page.d as { customStatuses?: unknown[] }).customStatuses).toEqual([
      expect.objectContaining({ userId: ana.id, text: 'On holiday' }),
    ]);
    // The member's user, never: it's presence.
    expect(JSON.stringify((page.d as { members: unknown[] }).members)).not.toContain('On holiday');

    // Removing it is announced too.
    luisClient.forget();
    expect((await setStatus(ana.cookie, null)).status).toBe(200);
    await luisClient.waitFor(presence(ana.id, withoutStatus), 'the status removed');

    for (const client of [anaTab, anaOtherTab, luisClient, luisAgain, anaAgain]) client.close();
  });

  it('never while you show as offline or invisible, but your own tabs see it', async () => {
    const { ana, luis, dm } = await pair();
    await setStatus(ana.cookie, { text: 'Hidden away', expiresIn: '1h' });
    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));
    const first = luisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((first?.d as { customStatuses?: unknown[] }).customStatuses).toEqual([
      expect.objectContaining({ userId: ana.id, text: 'Hidden away' }),
    ]);

    luisClient.forget();
    anaClient.forget();
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'invisible' } });
    const offline = await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'offline'),
      'Ana offline',
    );
    expect((offline.d as Presence).customStatus).toBeNull();
    // Her own tab: invisible, with her status still hers.
    await anaClient.waitFor(
      presence(ana.id, (p) => p.status === 'invisible' && p.customStatus?.text === 'Hidden away'),
      'her own invisible presence',
    );

    // Changing it while invisible tells nobody else anything.
    luisClient.forget();
    await setStatus(ana.cookie, { text: 'Still hidden', expiresIn: '1h' });
    await anaClient.waitFor(
      (frame) =>
        frame.t === GatewayEvent.USER_UPDATE &&
        (frame.d as { customStatus?: CustomStatus | null }).customStatus?.text === 'Still hidden',
      'her USER_UPDATE',
    );
    await waitABit();
    expect(
      luisClient.frames.filter(
        (frame) =>
          frame.t === GatewayEvent.PRESENCE_UPDATE &&
          JSON.stringify(frame.d).includes('Still hidden'),
      ),
    ).toHaveLength(0);

    // Nor in a READY or a members page.
    const luisAgain = await connect(await ticket(luis.cookie));
    const ready = luisAgain.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { customStatuses?: unknown[] }).customStatuses ?? []).toEqual([]);
    luisAgain.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId: dm.guildId, nonce: 'inv' } });
    const page = await luisAgain.waitFor(
      (frame) => frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK,
      'the members page',
    );
    expect((page.d as { customStatuses?: unknown[] }).customStatuses ?? []).toEqual([]);

    // Visible again: it comes back with her.
    anaClient.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'online' } });
    await luisClient.waitFor(presence(ana.id, withText('Still hidden')), 'back with her');

    // And when she closes, offline and without it.
    luisClient.forget();
    anaClient.close();
    const gone = await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'offline'),
      'Ana gone',
    );
    expect((gone.d as Presence).customStatus).toBeNull();

    luisClient.close();
    luisAgain.close();
  });

  it('expires by itself: cleared in Postgres and announced, with no client doing anything', async () => {
    const { ana, luis } = await pair();
    // One that expires in two seconds, written straight in (the API only offers 30 min and up).
    await db
      .update(schema.users)
      .set({
        customStatusText: 'Back in a sec',
        customStatusEmoji: { name: '⏳' },
        customStatusExpiresAt: new Date(Date.now() + 2000),
      })
      .where(eq(schema.users.id, BigInt(ana.id)));
    const anaClient = await connect(await ticket(ana.cookie));
    const luisClient = await connect(await ticket(luis.cookie));
    const ready = luisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { customStatuses?: { text: string }[] }).customStatuses).toEqual([
      expect.objectContaining({ userId: ana.id, text: 'Back in a sec' }),
    ]);

    const cleared = await luisClient.waitFor(
      presence(ana.id, (p) => p.status === 'online' && p.customStatus === null),
      'the expired status cleared',
    );
    expect((cleared.d as Presence).customStatus).toBeNull();
    // Her own tab too.
    await anaClient.waitFor(
      presence(
        ana.id,
        (p) => p.status === 'online' && p.customStatus === null && p.guildIds.length > 0,
      ),
      'her own tab',
    );
    const [row] = await db
      .select({
        text: schema.users.customStatusText,
        expiresAt: schema.users.customStatusExpiresAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, BigInt(ana.id)));
    expect(row).toEqual({ text: null, expiresAt: null });
    expect(await valkey.hget(presenceKey(ana.id), 'customStatus')).toBeNull();

    anaClient.close();
    luisClient.close();
  });

  it('a RESUME puts it back in the presence after the hash expired', async () => {
    const { ana, luis } = await pair();
    await setStatus(ana.cookie, { text: 'Resumed', expiresIn: '1h' });
    const anaClient = await connect(await ticket(ana.cookie));
    const sessionId = (
      anaClient.frames.find((frame) => frame.t === GatewayEvent.READY)?.d as { sessionId: string }
    ).sessionId;
    const lastSeq = Math.max(...anaClient.frames.map((frame) => (frame as { s?: number }).s ?? 0));
    // Valkey emptied in between (or the hash expired): the RESUME reads it from Postgres again.
    // The old connection stays open, as after a network drop: one closed before the RESUME
    // tears the session down, and resuming it is INVALID_SESSION (resume.test.ts).
    await valkey.del(presenceKey(ana.id));

    const resumed = new Client();
    await resumed.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
    resumed.send({
      op: Opcode.RESUME,
      d: { token: await ticket(ana.cookie), sessionId, seq: lastSeq },
    });
    await resumed.waitFor((frame) => frame.t === GatewayEvent.RESUMED, 'RESUMED');
    const luisClient = await connect(await ticket(luis.cookie));
    const ready = luisClient.frames.find((frame) => frame.t === GatewayEvent.READY);
    expect((ready?.d as { customStatuses?: unknown[] }).customStatuses).toEqual([
      expect.objectContaining({ userId: ana.id, text: 'Resumed' }),
    ]);

    resumed.close();
    luisClient.close();
  });
});

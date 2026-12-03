import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { and, asc, gt, inArray, isNull, schema } from '@klang/db';
import { GatewayEvent, Opcode, PLATFORM_BROADCAST_CHANNEL } from '@klang/protocol';
import { CLOUD_INSTANCE, generate } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * The staff's decisions, limits and banner in the gateway (0.0.22; docs/03, decisions, limits
 * and banner), against a real one (`dist`) freshly started, the API, Postgres and Valkey:
 *
 * - the READY carries the feature limits in force, the pending warnings with their whole
 *   `DecisionNotice` and the global banners, these from the gateway's memory;
 * - `PLATFORM_BANNERS_UPDATE` on `platform:broadcast` reaches every ready session and replaces
 *   what the next READYs carry;
 * - `DECISION_NOTICE` and `FEATURE_LIMITS_UPDATE` on a person's channel reach only them.
 *
 * Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_DECISIONS');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

interface Person {
  readonly cookie: string;
  readonly id: string;
}

interface Ready {
  featureLimits?: { kind: string; until: string; decision: string }[];
  pendingWarnings: Record<string, unknown>[];
  banners?: { id: string; text: Record<string, string> }[];
  instance?: unknown;
}

const valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
let gateway: ChildProcess | null = null;
const decisions: bigint[] = [];
const banners: bigint[] = [];
const clients: Client[] = [];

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
  for (let attempt = 0; attempt < 100; attempt++) {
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

async function ticket(person: Person): Promise<string> {
  const response = await fetch(`${API}/api/v1/gateway/ticket`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: person.cookie },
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

  of(event: string): Frame[] {
    return this.frames.filter((frame) => frame.t === event);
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

async function connect(person: Person): Promise<{ client: Client; ready: Ready }> {
  const token = await ticket(person);
  const client = new Client();
  clients.push(client);
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  const ready = await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return { client, ready: ready.d as Ready };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A decision written as the API leaves it (decisions.ts), straight to Postgres. */
async function decision(
  userId: string,
  values: Partial<typeof schema.platformSanctions.$inferInsert>,
): Promise<bigint> {
  const id = generate();
  await db.insert(schema.platformSanctions).values({
    id,
    userId: BigInt(userId),
    type: 'warning',
    reason: '',
    createdBy: 1n,
    reasonCode: 'spam',
    noticeRecipientId: BigInt(userId),
    ...values,
  });
  decisions.push(id);
  return id;
}

const NOTICE = {
  version: 1,
  locale: 'en',
  title: 'A warning from the Klang team',
  sections: [{ key: 'effects', text: 'Nothing changes on your account.' }],
};

/**
 * A banner far in the future: upcoming, so the READY carries it, and away from any the API
 * tests may create meanwhile (one at a time: `BANNER_OVERLAP`).
 */
const FUTURE = new Date('2099-01-01T00:00:00.000Z');
let futureBanner: bigint;

beforeAll(async () => {
  futureBanner = generate();
  await db.insert(schema.platformBanners).values({
    id: futureBanner,
    text: { en: 'Maintenance in 2099', es: 'Mantenimiento en 2099' },
    linkUrl: null,
    startsAt: FUTURE,
    endsAt: new Date(FUTURE.getTime() + 86_400_000),
    createdBy: 1n,
  });
  banners.push(futureBanner);
  // Started after the banner exists: it reads it from Postgres when starting.
  gateway = await start();
}, 30_000);

afterAll(async () => {
  for (const client of clients) client.close();
  gateway?.kill('SIGKILL');
  if (decisions.length > 0) {
    await db
      .delete(schema.platformSanctions)
      .where(inArray(schema.platformSanctions.id, decisions));
  }
  if (banners.length > 0) {
    await db
      .update(schema.platformBanners)
      .set({ cancelledAt: new Date() })
      .where(inArray(schema.platformBanners.id, banners));
  }
  // Every other gateway listening (the dev one) goes back to what Postgres says, as the API
  // would publish it.
  const live = await db
    .select()
    .from(schema.platformBanners)
    .where(
      and(
        isNull(schema.platformBanners.cancelledAt),
        gt(schema.platformBanners.endsAt, new Date()),
      ),
    )
    .orderBy(asc(schema.platformBanners.startsAt))
    .limit(5);
  await valkey.publish(
    PLATFORM_BROADCAST_CHANNEL,
    JSON.stringify({
      event: GatewayEvent.PLATFORM_BANNERS_UPDATE,
      data: {
        banners: live.map((row) => ({
          id: row.id.toString(),
          text: row.text,
          linkUrl: row.linkUrl,
          startsAt: row.startsAt.toISOString(),
          endsAt: row.endsAt.toISOString(),
        })),
      },
    }),
  );
  valkey.disconnect();
});

describe('the READY', () => {
  it('carries the feature limits in force, one per kind, and not the expired nor lifted ones', async () => {
    const person = await anonymous();
    const longest = new Date(Date.now() + 7 * 86_400_000);
    const live = await decision(person.id, {
      type: 'feature_limit',
      limits: ['direct_messages', 'friend_requests'],
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const longer = await decision(person.id, {
      type: 'feature_limit',
      limits: ['direct_messages'],
      expiresAt: longest,
    });
    await decision(person.id, {
      type: 'feature_limit',
      limits: ['reports'],
      expiresAt: new Date(Date.now() - 60_000),
    });
    await decision(person.id, {
      type: 'feature_limit',
      limits: ['purchases'],
      expiresAt: new Date(Date.now() + 86_400_000),
      revokedAt: new Date(),
    });

    const { ready } = await connect(person);
    const limits = [...(ready.featureLimits ?? [])].sort((a, b) => a.kind.localeCompare(b.kind));
    expect(limits).toEqual([
      { kind: 'direct_messages', until: longest.toISOString(), decision: longer.toString() },
      { kind: 'friend_requests', until: expect.any(String) as unknown, decision: live.toString() },
    ]);
  }, 30_000);

  it('carries the pending warnings with their whole notice, not the acknowledged ones', async () => {
    const person = await anonymous();
    const pending = await decision(person.id, {
      type: 'warning',
      reason: 'Please stop.',
      reasonCode: 'harassment',
      treatment: 'protected',
      notice: NOTICE,
    });
    await decision(person.id, { type: 'warning', acknowledgedAt: new Date(), notice: NOTICE });
    const { ready } = await connect(person);
    expect(ready.pendingWarnings).toHaveLength(1);
    expect(ready.pendingWarnings[0]).toMatchObject({
      id: pending.toString(),
      type: 'warning',
      reason: 'Please stop.',
      appealed: false,
      reasonCode: 'harassment',
      treatment: 'protected',
      notice: NOTICE,
      revokedAt: null,
    });
    expect(ready.featureLimits).toEqual([]);
  }, 30_000);

  it('carries the banners from the gateway’s memory', async () => {
    const { ready } = await connect(await anonymous());
    expect(ready.banners?.map((banner) => banner.id)).toContain(futureBanner.toString());
    expect(ready.banners?.find((b) => b.id === futureBanner.toString())?.text).toEqual({
      en: 'Maintenance in 2099',
      es: 'Mantenimiento en 2099',
    });
  }, 30_000);
});

describe('PLATFORM_BANNERS_UPDATE', () => {
  it('reaches every ready session, and the next READY carries the new list without a query', async () => {
    const [a, b] = await Promise.all([connect(await anonymous()), connect(await anonymous())]);
    const banner = {
      id: generate().toString(),
      text: { en: 'A broadcast banner' },
      linkUrl: 'https://status.klang.gg',
      startsAt: new Date(FUTURE.getTime() + 2 * 86_400_000).toISOString(),
      endsAt: new Date(FUTURE.getTime() + 3 * 86_400_000).toISOString(),
    };
    await valkey.publish(
      PLATFORM_BROADCAST_CHANNEL,
      JSON.stringify({ event: GatewayEvent.PLATFORM_BANNERS_UPDATE, data: { banners: [banner] } }),
    );
    for (const { client } of [a, b]) {
      const update = await client.waitFor(
        (frame) => frame.t === GatewayEvent.PLATFORM_BANNERS_UPDATE,
        'PLATFORM_BANNERS_UPDATE',
      );
      expect(update.d).toEqual({ banners: [banner] });
    }
    // The memory was replaced: a READY now carries this one, not the one in Postgres.
    const { ready } = await connect(await anonymous());
    expect(ready.banners).toEqual([banner]);
  }, 30_000);

  it('ignores what isn’t a banners update, or isn’t well formed', async () => {
    const { client } = await connect(await anonymous());
    const before = (await connect(await anonymous())).ready.banners;
    await valkey.publish(
      PLATFORM_BROADCAST_CHANNEL,
      JSON.stringify({ event: GatewayEvent.MESSAGE_CREATE, data: { id: '1' } }),
    );
    await valkey.publish(
      PLATFORM_BROADCAST_CHANNEL,
      JSON.stringify({ event: GatewayEvent.PLATFORM_BANNERS_UPDATE, data: { banners: 'nope' } }),
    );
    await valkey.publish(PLATFORM_BROADCAST_CHANNEL, 'not json');
    await sleep(500);
    expect(client.of(GatewayEvent.MESSAGE_CREATE)).toEqual([]);
    expect(client.of(GatewayEvent.PLATFORM_BANNERS_UPDATE)).toEqual([]);
    expect((await connect(await anonymous())).ready.banners).toEqual(before);
  }, 30_000);

  it('says which instance it is: Klang Cloud, the same for everyone (0.0.30, docs/14)', async () => {
    const { ready } = await connect(await anonymous());
    expect(ready.instance).toEqual(CLOUD_INSTANCE);
  }, 30_000);
});

describe('a person’s decision events', () => {
  it('DECISION_NOTICE and FEATURE_LIMITS_UPDATE reach only that person', async () => {
    const [ana, beto] = await Promise.all([anonymous(), anonymous()]);
    const [{ client: toAna }, { client: toBeto }] = await Promise.all([
      connect(ana),
      connect(beto),
    ]);
    const notice = {
      decision: {
        id: generate().toString(),
        type: 'content_removal',
        reason: '',
        expiresAt: null,
        createdAt: new Date().toISOString(),
        appealed: false,
        reasonCode: 'spam',
        treatment: 'standard',
        limits: null,
        notice: NOTICE,
        revokedAt: null,
      },
    };
    const limits = {
      limits: [
        {
          kind: 'direct_messages',
          until: new Date(Date.now() + 86_400_000).toISOString(),
          decision: generate().toString(),
        },
      ],
    };
    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({ event: GatewayEvent.DECISION_NOTICE, data: notice }),
    );
    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({ event: GatewayEvent.FEATURE_LIMITS_UPDATE, data: limits }),
    );
    expect(
      (await toAna.waitFor((f) => f.t === GatewayEvent.DECISION_NOTICE, 'DECISION_NOTICE')).d,
    ).toEqual(notice);
    expect(
      (await toAna.waitFor((f) => f.t === GatewayEvent.FEATURE_LIMITS_UPDATE, 'limits')).d,
    ).toEqual(limits);
    await sleep(300);
    expect(toBeto.of(GatewayEvent.DECISION_NOTICE)).toEqual([]);
    expect(toBeto.of(GatewayEvent.FEATURE_LIMITS_UPDATE)).toEqual([]);
    // A decision that isn't a sanction doesn't close the connection (only a ban or a
    // suspension does, with `SANCTION_APPLIED`).
    await valkey.publish(
      `user:${ana.id}`,
      JSON.stringify({
        event: GatewayEvent.SANCTION_APPLIED,
        data: { ...notice.decision, type: 'warning' },
      }),
    );
    await toAna.waitFor((f) => f.t === GatewayEvent.SANCTION_APPLIED, 'SANCTION_APPLIED');
    toAna.send({ op: Opcode.HEARTBEAT });
    await toAna.waitFor((f) => f.op === Opcode.HEARTBEAT_ACK, 'HEARTBEAT_ACK');
  }, 30_000);
});

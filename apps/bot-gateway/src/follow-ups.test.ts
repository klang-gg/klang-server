import type { ChildProcess } from 'node:child_process';
import { request } from 'node:http';

import { eq, schema } from '@klang/db';
import { createResumeBuffer } from '@klang/gateway-core';
import { toCompatId } from '@klang/shared';
import { generateBotToken } from '@klang/shared/server-only';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  API,
  BASIC_INTENTS,
  BotClient,
  as,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  createPerson,
  db,
  freePort,
  identify,
  install,
  startBotGateway,
  valkey,
  type Bot,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * The 0.0.25 security review's follow-ups in the bot gateway (U20, decided on 16 November 2026):
 *
 * - a ban of the owner closes their bots' connections with `4004`, and lifting it lets them in;
 * - a ceiling of failed token checks per real IP (behind the trusted proxy), and past it the IP
 *   is turned away;
 * - the resume buffer takes at most 5 MB per session in Valkey: past it the oldest frames go,
 *   and a `RESUME` from before them is `INVALID_SESSION` false.
 */
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const NOTE = 'Checked by the U20 tests';

let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let bot: Bot;

async function staffMember(): Promise<Person> {
  const person = await createPerson();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role: 'moderator' });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

function panel(person: Person) {
  return async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...ADMIN,
        cookie: person.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
    };
  };
}

/** The status of an upgrade from that IP (behind the trusted proxy): 101, or a refusal. */
function upgradeStatus(ip: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: 'localhost',
      port,
      path: '/?v=10&encoding=json',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
        'x-forwarded-for': ip,
      },
    });
    req.on('upgrade', (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  port = await freePort();
  // One trusted hop, as behind the hosting platform's proxy: the IP is the last
  // \`X-Forwarded-For\` entry.
  gateway = await startBotGateway(port, { TRUST_PROXY_HOPS: '1', BEHIND_CLOUDFLARE: 'false' });
  owner = await createDeveloper();
  server = await createGuild(owner, 'Follow-ups');
  bot = await createBot(owner);
  await install(owner, bot, server.id);
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await closeHarness();
});

describe('the owner’s decisions reach their bots', () => {
  it('a ban of the owner closes the bot with 4004; lifting it lets it identify again', async () => {
    const moderator = await staffMember();
    const live = await identify(port, bot, BASIC_INTENTS);
    await live.waitFor((frame) => frame.t === 'READY', 'READY');

    const ban = await panel(moderator)('POST', '/api/admin/v1/sanctions', {
      type: 'ban',
      userId: owner.id,
      reasonCode: 'spam',
      internalNote: NOTE,
    });
    expect(ban.status).toBe(201);
    try {
      expect(await live.waitClose()).toBe(4004);
      const again = await identify(port, bot, BASIC_INTENTS);
      expect(await again.waitClose()).toBe(4004);
    } finally {
      const lifted = await panel(moderator)(
        'POST',
        `/api/admin/v1/sanctions/${String(ban.body['id'])}/revoke`,
        { reason: NOTE },
      );
      expect(lifted.status).toBe(204);
    }
    const back = await identify(port, bot, BASIC_INTENTS);
    await back.waitFor((frame) => frame.t === 'READY', 'READY after the ban was lifted');
    back.close();
  }, 30_000);

  it('a ban decided by an API that didn’t suspend the bot (a 0.0.24 one) still keeps it out', async () => {
    // The decision alone, as the old API wrote it: the application stays unsuspended.
    const id = BigInt(Date.now()) * 4096n;
    await db.insert(schema.platformSanctions).values({
      id,
      userId: BigInt(owner.id),
      type: 'ban',
      reason: '',
      createdBy: BigInt(owner.id),
    });
    try {
      const refused = await identify(port, bot, BASIC_INTENTS);
      expect(await refused.waitClose()).toBe(4004);
    } finally {
      await db.delete(schema.platformSanctions).where(eq(schema.platformSanctions.id, id));
    }
  }, 30_000);
});

describe('failed token checks per IP', () => {
  const key = (ip: string) => `rl:bot-gw-auth-failures:${ip}`;

  it('past the ceiling, that IP is turned away (429 on upgrade, 4008 on IDENTIFY); others aren’t', async () => {
    const blocked = '203.0.113.7';
    const other = '203.0.113.8';
    await valkey.del(key(blocked), key(other));
    // Its bucket with a single failure left (the ceiling is 1000 every 10 minutes).
    await valkey.hset(key(blocked), { tokens: 1, updated: Date.now() });
    const forged = generateBotToken(toCompatId(BigInt(bot.id)) + 1n);

    const open = new BotClient(port, undefined, { 'x-forwarded-for': blocked });
    await open.waitFor((frame) => frame.op === 10, 'HELLO');
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = new BotClient(port, undefined, { 'x-forwarded-for': blocked });
      await client.waitFor((frame) => frame.op === 10, 'HELLO');
      client.send(2, { token: forged, intents: BASIC_INTENTS, properties: {} });
      expect(await client.waitClose()).toBe(4004);
    }
    // The counter lives in Valkey, per IP.
    expect(Number(await valkey.hget(key(blocked), 'tokens'))).toBeLessThan(1);

    expect(await upgradeStatus(blocked)).toBe(429);
    // A connection already open from there doesn't get to ask, even with a good token.
    open.send(2, { token: bot.token, intents: BASIC_INTENTS, properties: {} });
    expect(await open.waitClose()).toBe(4008);
    // Another IP is fine.
    expect(await upgradeStatus(other)).toBe(101);
    await valkey.del(key(blocked), key(other));
  }, 30_000);
});

describe('the resume buffer’s size in bytes', () => {
  it('the buffer keeps under its cap by dropping the oldest, and a resume from before them is refused', async () => {
    const buffer = createResumeBuffer({
      valkey,
      keyPrefix: 'bot-session-test:',
      size: 100,
      maxBufferBytes: 1000,
    });
    const session = `cap${Date.now().toString(36)}`;
    const frame = (seq: number) =>
      `{"op":0,"t":"MESSAGE_CREATE","s":${String(seq)},"d":{"content":"${'x'.repeat(200)}"}}`;
    for (let seq = 1; seq <= 10; seq++) await buffer.bufferFrame(session, frame(seq));
    const kept = await valkey.lrange(`bot-session-test:${session}`, 0, -1);
    const bytes = kept.reduce((total, item) => total + Buffer.byteLength(item), 0);
    expect(bytes).toBeLessThanOrEqual(1000);
    expect(Number(await valkey.get(`bot-session-test:${session}:bytes`))).toBe(bytes);
    // Only the newest are there: from just before them, it resumes; from earlier, it can't.
    const first = 10 - kept.length + 1;
    expect((await buffer.readResumeBuffer(session, first - 1))?.frames).toHaveLength(kept.length);
    expect(await buffer.readResumeBuffer(session, first - 2)).toBeNull();
    await buffer.dropBuffer(session);
    expect(await valkey.exists(`bot-session-test:${session}:bytes`)).toBe(0);
  });

  it('a bot whose buffer passed 5 MB while it was away identifies again', async () => {
    const client = await identify(port, bot, BASIC_INTENTS);
    const ready = await client.waitFor((frame) => frame.t === 'READY', 'READY');
    await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    const sessionId = (ready.d as { session_id: string }).session_id;
    client.close(4000);
    await client.waitClose();

    // As if 5 MB of events had piled up for it: the next one pushes the oldest out.
    await valkey.set(`bot-session:${sessionId}:bytes`, String(5 * 1024 * 1024 - 100));
    const sent = await as(owner)('POST', `/api/v1/channels/${server.general}/messages`, {
      content: 'while away',
    });
    expect(sent.status).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(Number(await valkey.get(`bot-session:${sessionId}:bytes`))).toBeLessThanOrEqual(
      5 * 1024 * 1024,
    );

    // From the READY (seq 1): its GUILD_CREATE is no longer there to replay.
    const again = new BotClient(port);
    await again.waitFor((frame) => frame.op === 10, 'HELLO');
    again.send(6, { token: bot.token, session_id: sessionId, seq: 1 });
    const invalid = await again.waitFor((frame) => frame.op === 9, 'INVALID_SESSION');
    expect(invalid.d).toBe(false);
    again.close();
  }, 30_000);
});

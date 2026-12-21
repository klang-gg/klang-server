import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { and, eq, schema, sql } from '@klang/db';
import {
  CloseCode,
  GATEWAY_RATE_LIMITS,
  GatewayEvent,
  MAX_SESSIONS_PER_USER,
  Opcode,
} from '@klang/protocol';
import { Permission, VOICE_KEYS, generate, presenceKey, presenceSessionsKey } from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { MAX_WAITING_PER_USER } from './members.js';
import { connectionKey } from './rate-limits.js';
import { MAX_MIRRORED_FRAME_BYTES, mirrorOf } from './sessions.js';
import { getTestPort } from './testing/ports.js';

/**
 * The gateway's hardening of 0.0.22 (docs/09, gateway; docs/03, limits), against a real one
 * (`dist`) freshly started, the API, Postgres and Valkey:
 *
 * - op 13 and op 4 don't go through the fanout queue, and have their own buckets; op 4
 *   repeated without changes fans nothing out;
 * - 15 s to identify, a cap of sessions per person, the READY not mirrored whole;
 * - a ticket whose session was signed out, or whose account was sanctioned or had its
 *   deletion requested, doesn't come in;
 * - a close right after IDENTIFY leaves nothing behind;
 * - voice: the blocked DM, the leave of a private channel and the server mute that stays.
 *
 * Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_HARDENING');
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

const valkey = new Valkey(process.env['VALKEY_URL'] ?? 'redis://localhost:6379');
let gateway: ChildProcess | null = null;
const cleanup: (() => Promise<unknown>)[] = [];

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

/** Creating servers requires a registered account (docs/00). */
async function registered(): Promise<Person> {
  const person = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const response = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...ORIGIN, cookie: person.cookie },
    body: JSON.stringify({
      username: `h${suffix}`,
      displayName: 'Probador',
      email: `h${suffix}@ejemplo.com`,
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
  return (await call(person, 'POST', '/api/v1/gateway/ticket', {})).body?.['token'] as string;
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
      this.closeCode = event.code;
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  close(): void {
    this.socket.close();
  }

  get sessionId(): string {
    return (this.frames.find((frame) => frame.op === Opcode.HELLO)?.d as { sessionId: string })
      .sessionId;
  }

  async waitFor(predicate: (frame: Frame) => boolean, what: string): Promise<Frame> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not arrive. Received: ${JSON.stringify(this.frames)}`);
  }

  async closed(): Promise<number> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (this.closeCode !== null) return this.closeCode;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('The connection did not close.');
  }

  voiceOf(userId: string): Frame[] {
    return this.frames.filter(
      (frame) =>
        frame.t === GatewayEvent.VOICE_STATE_UPDATE &&
        (frame.d as { userId?: string }).userId === userId,
    );
  }
}

async function hello(): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  return client;
}

async function connect(person: Person): Promise<Client> {
  const token = await ticket(person);
  const client = await hello();
  client.send({ op: Opcode.IDENTIFY, d: { token } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A server with a voice channel, its owner and a member who came in by invite. */
async function server(name: string) {
  const owner = await registered();
  const member = await anonymous();
  const created = (await call(owner, 'POST', '/api/v1/guilds', { name })).body as {
    id: string;
    channels: { id: string }[];
    roles: { id: string; isEveryone: boolean }[];
  };
  cleanup.push(() => db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(created.id))));
  const text = created.channels[0]?.id ?? '';
  const everyone = created.roles.find((role) => role.isEveryone)?.id ?? '';
  const voice = String(
    (await call(owner, 'POST', `/api/v1/guilds/${created.id}/channels`, { type: 'voice', name }))
      .body?.['id'],
  );
  const invite = await call(owner, 'POST', `/api/v1/channels/${text}/invites`, {});
  await call(member, 'POST', `/api/v1/invites/${String(invite.body?.['code'])}`);
  return { owner, member, guildId: created.id, text, voice, everyone };
}

const join = (guildId: string, channelId: string | null, selfMute = false) => ({
  op: Opcode.VOICE_STATE_UPDATE,
  d: { guildId, channelId, selfMute, selfDeaf: false },
});

beforeAll(async () => {
  gateway = await start();
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  for (const step of cleanup) await step();
  valkey.disconnect();
});

describe('the handshake', () => {
  it('a connection that never identifies is closed with 4013 after 15 s', async () => {
    const client = await hello();
    // Heartbeating doesn't keep it alive: that's what it used to do.
    client.send({ op: Opcode.HEARTBEAT });
    await sleep(14_000);
    expect(client.closeCode).toBeNull();
    for (let waited = 0; client.closeCode === null && waited < 3_000; waited += 100) {
      await sleep(100);
    }
    expect(client.closeCode).toBe(CloseCode.IDENTIFY_TIMEOUT);
  }, 30_000);

  it('a ticket whose session was signed out meanwhile: 4012', async () => {
    const person = await anonymous();
    const token = await ticket(person);
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, BigInt(person.id)));
    const client = await hello();
    client.send({ op: Opcode.IDENTIFY, d: { token } });
    expect(await client.closed()).toBe(CloseCode.SESSION_REVOKED);
  });

  it('a ticket of an account sanctioned meanwhile: 4010', async () => {
    const person = await anonymous();
    const token = await ticket(person);
    const id = generate();
    await db.insert(schema.platformSanctions).values({
      id,
      userId: BigInt(person.id),
      type: 'ban',
      reason: 'Prueba',
      createdBy: BigInt(person.id),
    });
    cleanup.push(() =>
      db.delete(schema.platformSanctions).where(eq(schema.platformSanctions.id, id)),
    );
    const client = await hello();
    client.send({ op: Opcode.IDENTIFY, d: { token } });
    expect(await client.closed()).toBe(CloseCode.ACCOUNT_SANCTIONED);
  });

  it('a ticket of an account whose deletion was requested meanwhile: 4011', async () => {
    const person = await anonymous();
    const token = await ticket(person);
    await db
      .update(schema.users)
      .set({ deletionScheduledFor: new Date(Date.now() + 86_400_000) })
      .where(eq(schema.users.id, BigInt(person.id)));
    const client = await hello();
    client.send({ op: Opcode.IDENTIFY, d: { token } });
    expect(await client.closed()).toBe(CloseCode.ACCOUNT_DELETED);
  });

  it('closing right after IDENTIFY leaves neither its presence nor its subscription behind', async () => {
    const person = await anonymous();
    const token = await ticket(person);
    const client = await hello();
    const { sessionId } = client;
    client.send({ op: Opcode.IDENTIFY, d: { token } });
    client.close();
    // Enough for the READY to have been built had the connection stayed.
    await sleep(1_500);
    expect(await valkey.sismember(presenceSessionsKey(person.id), sessionId)).toBe(0);
    expect(await valkey.exists(presenceKey(person.id))).toBe(0);
  });
});

describe('the RESUME buffer', () => {
  it('keeps only the `s` of the READY, and a RESUME from before it identifies again', async () => {
    const person = await anonymous();
    const client = await connect(person);
    const { sessionId } = client;
    const [first] = await valkey.lrange(`session:${sessionId}`, 0, 0);
    expect(first).toBe('{"gap":true,"s":1}');

    const again = await hello();
    again.send({
      op: Opcode.RESUME,
      d: { token: await ticket(person), sessionId, seq: 0 },
    });
    await again.waitFor((frame) => frame.op === Opcode.INVALID_SESSION, 'INVALID_SESSION');
    client.close();
  });

  /**
   * Since Klang 0.0.30 the RESUME checks the account in the same round trip as the guilds and the
   * preferences, after taking the session over (docs/01, "Medir el READY", 0.0.30): it still
   * closes with the reason, writes nothing (no replay, no RESUMED) and leaves no presence.
   */
  async function resumeAfter(change: (person: Person) => Promise<unknown>): Promise<{
    client: Client;
    person: Person;
    sessionId: string;
  }> {
    const person = await anonymous();
    const first = await connect(person);
    const { sessionId } = first;
    const seq = Math.max(...first.frames.flatMap((frame) => (frame.s == null ? [] : [frame.s])));
    // Something for the buffer after the READY: a RESUME let in would replay it.
    await call(person, 'PATCH', '/api/v1/users/@me', { displayName: 'Before the drop' });
    await first.waitFor((frame) => frame.t === GatewayEvent.USER_UPDATE, 'USER_UPDATE');
    first.close();
    const token = await ticket(person);
    await change(person);
    const client = await hello();
    client.send({ op: Opcode.RESUME, d: { token, sessionId, seq } });
    return { client, person, sessionId };
  }

  it('a RESUME whose session was signed out meanwhile: 4012, with nothing written', async () => {
    const { client, person, sessionId } = await resumeAfter((person) =>
      db.delete(schema.sessions).where(eq(schema.sessions.userId, BigInt(person.id))),
    );
    expect(await client.closed()).toBe(CloseCode.SESSION_REVOKED);
    expect(client.frames.filter((frame) => frame.op !== Opcode.HELLO)).toEqual([]);
    expect(await valkey.sismember(presenceSessionsKey(person.id), sessionId)).toBe(0);
  });

  it('a RESUME of an account sanctioned meanwhile: 4010, with nothing written', async () => {
    const id = generate();
    const { client, person, sessionId } = await resumeAfter(async (person) => {
      await db.insert(schema.platformSanctions).values({
        id,
        userId: BigInt(person.id),
        type: 'suspension',
        reason: 'Prueba',
        expiresAt: new Date(Date.now() + 86_400_000),
        createdBy: BigInt(person.id),
      });
      cleanup.push(() =>
        db.delete(schema.platformSanctions).where(eq(schema.platformSanctions.id, id)),
      );
    });
    expect(await client.closed()).toBe(CloseCode.ACCOUNT_SANCTIONED);
    expect(client.frames.filter((frame) => frame.op !== Opcode.HELLO)).toEqual([]);
    expect(await valkey.sismember(presenceSessionsKey(person.id), sessionId)).toBe(0);
  });

  it('a RESUME of an account whose deletion was requested meanwhile: 4011', async () => {
    const { client } = await resumeAfter((person) =>
      db
        .update(schema.users)
        .set({ deletionScheduledFor: new Date(Date.now() + 86_400_000) })
        .where(eq(schema.users.id, BigInt(person.id))),
    );
    expect(await client.closed()).toBe(CloseCode.ACCOUNT_DELETED);
    expect(client.frames.filter((frame) => frame.op !== Opcode.HELLO)).toEqual([]);
  });

  it("resuming someone else's session is refused, and theirs stays open", async () => {
    const owner = await anonymous();
    const theirs = await connect(owner);
    const intruder = await anonymous();
    const client = await hello();
    client.send({
      op: Opcode.RESUME,
      d: { token: await ticket(intruder), sessionId: theirs.sessionId, seq: 1 },
    });
    await client.waitFor((frame) => frame.op === Opcode.INVALID_SESSION, 'INVALID_SESSION');
    expect(client.frames.some((frame) => frame.t === GatewayEvent.RESUMED)).toBe(false);
    await sleep(300);
    expect(theirs.closeCode).toBeNull();
    theirs.close();
  });

  it('a frame over the size is mirrored as its gap', () => {
    const small = '{"op":0,"t":"X","s":7,"d":{}}';
    expect(mirrorOf(small)).toBe(small);
    const big = `{"op":0,"t":"X","s":8,"d":"${'a'.repeat(MAX_MIRRORED_FRAME_BYTES)}"}`;
    expect(mirrorOf(big)).toBe('{"gap":true,"s":8}');
    expect(mirrorOf(small, false)).toBe('{"gap":true,"s":7}');
  });
});

describe('sessions per person', () => {
  it(`the ${String(MAX_SESSIONS_PER_USER + 1)}th closes the oldest with 4014`, async () => {
    const person = await anonymous();
    const clients: Client[] = [];
    for (let index = 0; index < MAX_SESSIONS_PER_USER; index++) {
      clients.push(await connect(person));
    }
    await sleep(200);
    expect(clients.every((client) => client.closeCode === null)).toBe(true);

    clients.push(await connect(person));
    expect(await clients[0]?.closed()).toBe(CloseCode.TOO_MANY_SESSIONS);
    await sleep(200);
    expect(clients.slice(1).every((client) => client.closeCode === null)).toBe(true);
    for (const client of clients) client.close();
  }, 30_000);
});

describe('per-IP limit', () => {
  it('an IPv6 counts by its /64; an IPv4, as is', () => {
    expect(connectionKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(connectionKey('2001:db8:1:2:bbbb:cccc:dddd:eeee')).toBe('2001:db8:1:2::/64');
    expect(connectionKey('203.0.113.9')).toBe('203.0.113.9');
    expect(connectionKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    // What it doesn't group, as written (the tests connect from loopback).
    expect(connectionKey('127.0.0.1')).toBe('127.0.0.1');
  });
});

describe('REQUEST_MEMBERS', () => {
  it('a search stuck in Postgres holds up neither the events nor the instance', async () => {
    const { owner, guildId } = await server('Con búsquedas');
    const client = await connect(owner);

    // `users` locked, as a slow search would: the page waits for it (and is cut off by its
    // statement_timeout); the fanout doesn't read it. Raw SQL justified: a lock, only here.
    const locked = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`);
      await sleep(1_500);
    });
    await sleep(100);
    client.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId, query: 'zzzz', nonce: 'stuck' } });
    await sleep(50);
    const sentAt = Date.now();
    await valkey.publish(
      `guild:${guildId}`,
      JSON.stringify({ event: GatewayEvent.TYPING_START, data: { guildId, marker: 'behind' } }),
    );
    await client.waitFor(
      (frame) => (frame.d as { marker?: string } | undefined)?.marker === 'behind',
      'the event behind the search',
    );
    // Before 0.0.22 it waited for the search, in the same queue: the lock's 1.5 s.
    expect(Date.now() - sentAt).toBeLessThan(500);
    // And the search, cut off, is answered empty.
    const answer = await client.waitFor(
      (frame) => (frame.d as { nonce?: string } | undefined)?.nonce === 'stuck',
      'the search answer',
    );
    expect((answer.d as { members: unknown[] }).members).toEqual([]);
    await locked;
    client.close();
  });

  it(`searches go over their bucket (${String(GATEWAY_RATE_LIMITS.memberSearch.capacity)}) unanswered, without closing`, async () => {
    const { owner, guildId } = await server('Muchas búsquedas');
    const client = await connect(owner);
    const total = GATEWAY_RATE_LIMITS.memberSearch.capacity + 8;
    // In bursts of six: what the member slots take (two at once, four waiting per person);
    // beyond that a burst is dropped by the slots, not by the bucket.
    for (let index = 0; index < total; index++) {
      client.send({
        op: Opcode.REQUEST_MEMBERS,
        d: { guildId, query: 'pro', nonce: `n${String(index)}` },
      });
      if (index % 6 === 5) await sleep(300);
    }
    await sleep(1_500);
    const answers = client.frames.filter((frame) => frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK);
    expect(answers.length).toBeGreaterThanOrEqual(GATEWAY_RATE_LIMITS.memberSearch.capacity);
    // One more may come in as the bucket refills meanwhile.
    expect(answers.length).toBeLessThanOrEqual(GATEWAY_RATE_LIMITS.memberSearch.capacity + 2);
    expect(client.closeCode).toBeNull();
    // Pages without a search aren't held by it.
    client.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId, nonce: 'page' } });
    await client.waitFor(
      (frame) => (frame.d as { nonce?: string } | undefined)?.nonce === 'page',
      'the page',
    );
    client.close();
  });

  /** The nonces of the chunks a client got that start with `prefix`. */
  const answered = (client: Client, prefix: string) =>
    client.frames.filter(
      (frame) =>
        frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK &&
        ((frame.d as { nonce?: string }).nonce ?? '').startsWith(prefix),
    ).length;

  it(`pages spend a bucket of their own (${String(GATEWAY_RATE_LIMITS.memberPages.capacity)}), looser than the search one`, async () => {
    const { owner, guildId } = await server('Muchas páginas');
    const client = await connect(owner);
    const capacity = GATEWAY_RATE_LIMITS.memberPages.capacity;
    // In bursts of what one person may have waiting, each one waited for: that way they fit
    // even if the process's two slots are still busy with something else (six, two in the
    // slots and four waiting, lost the last ones in CI when a slot wasn't free yet).
    for (let sent = 0; sent < capacity;) {
      const burst = Math.min(MAX_WAITING_PER_USER, capacity - sent);
      for (let index = 0; index < burst; index++) {
        client.send({
          op: Opcode.REQUEST_MEMBERS,
          d: { guildId, nonce: `p${String(sent + index)}` },
        });
      }
      sent += burst;
      const last = `p${String(sent - 1)}`;
      await client.waitFor(
        (frame) => (frame.d as { nonce?: string } | undefined)?.nonce === last,
        'the burst',
      );
    }
    await sleep(100);
    expect(answered(client, 'p')).toBe(capacity);
    // Over it: before, pages only counted in `frames` and all six were answered.
    for (let index = 0; index < 6; index++) {
      client.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId, nonce: `q${String(index)}` } });
    }
    await sleep(500);
    // What refilled meanwhile (three a second) may go through.
    expect(answered(client, 'q')).toBeLessThanOrEqual(3);
    expect(client.closeCode).toBeNull();
    client.close();
  });

  it(`one person waits for at most ${String(MAX_WAITING_PER_USER)} member slots; the rest is dropped`, async () => {
    const { owner, guildId } = await server('Páginas en cola');
    const client = await connect(owner);
    // `users` locked, so the two pages that take the slots wait, and so do the queued ones.
    // Raw SQL justified: a lock, only here.
    const locked = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE users IN ACCESS EXCLUSIVE MODE`);
      await sleep(800);
    });
    await sleep(100);
    for (let index = 0; index < 10; index++) {
      client.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId, nonce: `w${String(index)}` } });
    }
    await locked;
    await sleep(800);
    // Two in the slots and four waiting; the other four, never answered.
    expect(answered(client, 'w')).toBe(2 + MAX_WAITING_PER_USER);
    client.close();
  });
});

describe('VOICE_STATE_UPDATE (op 4)', () => {
  it('the same state again fans nothing out; over the bucket, it is refused', async () => {
    const { owner, member, guildId, voice } = await server('Con voz repetida');
    const watcher = await connect(owner);
    const client = await connect(member);

    client.send(join(guildId, voice));
    await watcher.waitFor((frame) => watcher.voiceOf(member.id).includes(frame), 'the join');
    for (let index = 0; index < 5; index++) client.send(join(guildId, voice));
    await sleep(500);
    expect(watcher.voiceOf(member.id)).toHaveLength(1);

    // Mute toggles: each one changes something, but only the bucket's worth go out.
    const before = watcher.voiceOf(member.id).length;
    for (let index = 0; index < GATEWAY_RATE_LIMITS.voice.capacity + 5; index++) {
      client.send(join(guildId, voice, index % 2 === 0));
    }
    await sleep(1_500);
    const fannedOut = watcher.voiceOf(member.id).length - before;
    // Six were spent already (the join and the five repeats): four left, one more at most
    // refilled meanwhile. Before 0.0.22, all fifteen went out.
    expect(fannedOut).toBeGreaterThan(0);
    expect(fannedOut).toBeLessThanOrEqual(GATEWAY_RATE_LIMITS.voice.capacity - 6 + 1);
    expect(client.closeCode).toBeNull();
    client.send(join(guildId, null));
    watcher.close();
    client.close();
  });

  it('the leave of a private channel only reaches whoever sees it', async () => {
    const { owner, member, guildId, voice, everyone } = await server('Con voz privada');
    const closed = await call(owner, 'PUT', `/api/v1/channels/${voice}/permissions/${everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });
    expect(closed.status).toBe(204);
    const outsider = await connect(member);
    const inside = await connect(owner);

    inside.send(join(guildId, voice));
    await inside.waitFor((frame) => inside.voiceOf(owner.id).includes(frame), 'the join');
    inside.send(join(guildId, null));
    await inside.waitFor(
      (frame) =>
        inside.voiceOf(owner.id).includes(frame) &&
        (frame.d as { channelId: unknown }).channelId === null,
      'the leave',
    );
    await sleep(300);
    expect(outsider.voiceOf(owner.id)).toEqual([]);
    outsider.close();
    inside.close();
  });

  it('a server mute stays when leaving and coming back', async () => {
    const { owner, member, guildId, voice } = await server('Con silencio');
    await db
      .update(schema.guildMembers)
      .set({ isMutedByServer: true })
      .where(
        and(
          eq(schema.guildMembers.guildId, BigInt(guildId)),
          eq(schema.guildMembers.userId, BigInt(member.id)),
        ),
      );
    const watcher = await connect(owner);
    const client = await connect(member);
    client.send(join(guildId, voice));
    const joined = await watcher.waitFor(
      (frame) => watcher.voiceOf(member.id).includes(frame),
      'the join',
    );
    expect(joined.d).toMatchObject({ channelId: voice, mute: true, deaf: false });
    client.send(join(guildId, null));
    watcher.close();
    client.close();
  });

  it('in a DM with a block, joining the call is refused', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const dm = await call(ana, 'POST', '/api/v1/users/@me/channels', { recipientIds: [luis.id] });
    const guildId = dm.body?.['guildId'] as string;
    const channelId = dm.body?.['channelId'] as string;
    const blocked = await call(luis, 'PUT', `/api/v1/users/@me/relationships/${ana.id}`, {
      type: 'blocked',
    });
    expect(blocked.status).toBe(204);

    const luisClient = await connect(luis);
    const anaClient = await connect(ana);
    anaClient.send(join(guildId, channelId));
    // Only she gets her real state back: out.
    const answer = await anaClient.waitFor(
      (frame) => anaClient.voiceOf(ana.id).includes(frame),
      'her real state',
    );
    expect((answer.d as { channelId: unknown }).channelId).toBeNull();
    await sleep(300);
    expect(luisClient.voiceOf(ana.id)).toEqual([]);
    anaClient.close();
    luisClient.close();
  });

  it('in a DM with a bot, joining the call is refused: a bot never answers', async () => {
    const ana = await anonymous();
    const botId = generate();
    const guildId = generate();
    const channelId = generate();
    await db.insert(schema.users).values({
      id: botId,
      username: `bot${botId.toString(36)}`,
      displayName: 'Call bot',
      email: `${botId.toString()}@bots.invalid`,
      bot: true,
    });
    cleanup.push(() => db.delete(schema.users).where(eq(schema.users.id, botId)));
    // The DM as the API leaves it (`findOrCreateDirectMessage`).
    await db.insert(schema.guilds).values({ id: guildId, type: 'dm' });
    cleanup.push(() => db.delete(schema.guilds).where(eq(schema.guilds.id, guildId)));
    await db.insert(schema.guildMembers).values([
      { guildId, userId: BigInt(ana.id) },
      { guildId, userId: botId },
    ]);
    await db.insert(schema.channels).values({ id: channelId, guildId, type: 'text', name: 'dm' });

    const anaClient = await connect(ana);
    anaClient.send(join(guildId.toString(), channelId.toString()));
    const answer = await anaClient.waitFor(
      (frame) => anaClient.voiceOf(ana.id).includes(frame),
      'her real state',
    );
    expect((answer.d as { channelId: unknown }).channelId).toBeNull();
    expect(await valkey.hget(VOICE_KEYS.guild(guildId.toString()), ana.id)).toBeNull();
    anaClient.close();
  });
});

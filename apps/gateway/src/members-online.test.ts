import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { eq, inArray, schema } from '@klang/db';
import { CloseCode, GatewayEvent, MEMBERS_CHUNK_LIMIT, Opcode } from '@klang/protocol';
import { generate } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { getTestPort } from './testing/ports.js';

/**
 * Who is online first (Klang 0.0.32, docs/03, `REQUEST_MEMBERS`), against a real gateway
 * (`dist`), the API, Postgres and Valkey.
 *
 * Ana's server has more than a page of members who never connect (inserted straight into the
 * database, with ids older than everyone else's), and then, with newer accounts: Bea, online;
 * Ines, invisible; and Hugo, online but only for his friends (R6). Nora isn't in the server.
 * Bea falls beyond the first page, and still comes in the answer to `online`; Ines and Hugo
 * don't. `userIds` returns only members.
 *
 * Needs the infrastructure and the API running, like the other integration tests.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const ORIGIN = {
  origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173',
  'content-type': 'application/json',
};
const PORT = await getTestPort('GATEWAY_TEST_PORT_MEMBERS_ONLINE');
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

interface Frame {
  op: number;
  t?: string;
  s?: number;
  d?: unknown;
}

interface Chunk {
  guildId: string;
  members: { user: { id: string; status: string } }[];
  nextCursor: string | null;
  query: string | null;
  nonce: string | null;
  online?: true;
  userIds?: string[];
}

interface Person {
  readonly cookie: string;
  readonly id: string;
}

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

async function call(
  person: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: person.cookie },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
  return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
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
  await call(person, 'POST', '/api/v1/users/@me/claim', {
    username: `mo${suffix}`,
    displayName: 'Ana',
    email: `mo${suffix}@example.com`,
    password: 'a-long-enough-password',
  });
  return person;
}

async function ticket(person: Person): Promise<string> {
  return String((await call(person, 'POST', '/api/v1/gateway/ticket', {}))['token']);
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

  async waitFor(predicate: (frame: Frame) => boolean, what: string): Promise<Frame> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what} did not arrive. Received: ${JSON.stringify(this.frames)}`);
  }

  /** Asks for members with a nonce of its own and waits for the answer. */
  async members(request: Record<string, unknown>, nonce: string): Promise<Chunk> {
    this.send({ op: Opcode.REQUEST_MEMBERS, d: { ...request, nonce } });
    const frame = await this.waitFor(
      (candidate) =>
        candidate.t === GatewayEvent.GUILD_MEMBERS_CHUNK && (candidate.d as Chunk).nonce === nonce,
      `the answer ${nonce}`,
    );
    return frame.d as Chunk;
  }
}

async function connect(person: Person): Promise<Client> {
  const client = new Client();
  await client.waitFor((frame) => frame.op === Opcode.HELLO, 'HELLO');
  client.send({ op: Opcode.IDENTIFY, d: { token: await ticket(person) } });
  await client.waitFor((frame) => frame.t === GatewayEvent.READY, 'READY');
  return client;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const idsOf = (chunk: Chunk): string[] => chunk.members.map((member) => member.user.id);

/** More than a page of members, so that whoever joins after them falls beyond the first one. */
const FILLERS = MEMBERS_CHUNK_LIMIT + 20;

let ana: Person;
let bea: Person;
let ines: Person;
let hugo: Person;
let nora: Person;
let guildId = '';
const clients: Client[] = [];
let anaClient: Client;

beforeAll(async () => {
  gateway = await start();
  ana = await registered();
  const created = await call(ana, 'POST', '/api/v1/guilds', { name: 'Online first' });
  guildId = String(created['id']);
  cleanup.push(() => db.delete(schema.guilds).where(eq(schema.guilds.id, BigInt(guildId))));
  const text = (created['channels'] as { id: string }[])[0]?.id ?? '';

  // Members who never connect, with ids older than the people below.
  const fillers = Array.from({ length: FILLERS }, () => generate());
  await db.insert(schema.users).values(
    fillers.map((id) => ({
      id,
      username: `mofill${id.toString(36)}`,
      displayName: 'Filler',
      email: `${id.toString()}@fillers.invalid`,
    })),
  );
  cleanup.push(() => db.delete(schema.users).where(inArray(schema.users.id, fillers)));
  await db
    .insert(schema.guildMembers)
    .values(fillers.map((userId) => ({ guildId: BigInt(guildId), userId })));

  // The people who connect: newer accounts, so newer ids.
  [bea, ines, hugo, nora] = [
    await anonymous(),
    await anonymous(),
    await anonymous(),
    await anonymous(),
  ];
  const code = String((await call(ana, 'POST', `/api/v1/channels/${text}/invites`, {}))['code']);
  for (const person of [bea, ines, hugo]) await call(person, 'POST', `/api/v1/invites/${code}`);
  await call(hugo, 'PATCH', '/api/v1/users/@me/settings', { presenceAudience: 'friends' });

  for (const person of [bea, ines, hugo, nora]) clients.push(await connect(person));
  const inesClient = clients[1];
  inesClient?.send({ op: Opcode.PRESENCE_UPDATE, d: { status: 'invisible' } });
  anaClient = await connect(ana);
  clients.push(anaClient);
  // The invisible status reaches Valkey before anyone asks.
  await sleep(500);
}, 60_000);

afterAll(async () => {
  for (const client of clients) client.close();
  for (const step of cleanup.reverse()) await step();
  gateway?.kill();
});

describe('REQUEST_MEMBERS online (0.0.32)', () => {
  it('an online member beyond the first page comes in the online answer', async () => {
    const page = await anaClient.members({ guildId }, 'page1');
    expect(page.members).toHaveLength(MEMBERS_CHUNK_LIMIT);
    expect(page.nextCursor).not.toBeNull();
    expect(page.online).toBeUndefined();
    expect(idsOf(page)).not.toContain(bea.id);

    const online = await anaClient.members({ guildId, online: true }, 'online1');
    expect(online.online).toBe(true);
    expect(online.nextCursor).toBeNull();
    expect(online.query).toBeNull();
    expect(idsOf(online)).toContain(bea.id);
    // You always see yourself.
    expect(idsOf(online)).toContain(ana.id);
    expect(online.members.every((member) => member.user.status !== 'offline')).toBe(true);
  });

  it('leaves out the invisible and whoever hides their status on servers', async () => {
    const online = await anaClient.members({ guildId, online: true }, 'online2');
    expect(idsOf(online)).not.toContain(ines.id);
    expect(idsOf(online)).not.toContain(hugo.id);
    // Nor anyone who never connected.
    expect(idsOf(online).sort()).toEqual([ana.id, bea.id].sort());
  });

  it('whoever is not a member gets no answer, as with the pages', async () => {
    const noraClient = clients[3];
    if (!noraClient) throw new Error('Nora is not connected.');
    noraClient.send({ op: Opcode.REQUEST_MEMBERS, d: { guildId, online: true, nonce: 'n1' } });
    noraClient.send({
      op: Opcode.REQUEST_MEMBERS,
      d: { guildId, userIds: [bea.id], nonce: 'n2' },
    });
    await sleep(800);
    expect(noraClient.frames.some((frame) => frame.t === GatewayEvent.GUILD_MEMBERS_CHUNK)).toBe(
      false,
    );
    expect(noraClient.closeCode).toBeNull();
  });

  it('userIds returns only those who are members, with the path rule', async () => {
    const some = await anaClient.members(
      { guildId, userIds: [bea.id, nora.id, hugo.id, ines.id] },
      'ids1',
    );
    expect(some.userIds).toEqual([bea.id, nora.id, hugo.id, ines.id]);
    expect(some.online).toBeUndefined();
    expect(some.nextCursor).toBeNull();
    expect(idsOf(some).sort()).toEqual([bea.id, hugo.id, ines.id].sort());
    const statusOf = (id: string) => some.members.find((member) => member.user.id === id)?.user;
    expect(statusOf(bea.id)?.status).toBe('online');
    // Members still, but this path shows them offline.
    expect(statusOf(hugo.id)?.status).toBe('offline');
    expect(statusOf(ines.id)?.status).toBe('offline');
  });

  it('online and userIds together close with an invalid payload', async () => {
    const client = await connect(bea);
    clients.push(client);
    client.send({
      op: Opcode.REQUEST_MEMBERS,
      d: { guildId, online: true, userIds: [ana.id] },
    });
    for (let attempt = 0; attempt < 60 && client.closeCode === null; attempt++) await sleep(50);
    expect(client.closeCode).toBe(CloseCode.INVALID_PAYLOAD);
  });
});

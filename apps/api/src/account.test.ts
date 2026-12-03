import { and, eq, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { purgeDueAccounts } from './delete-account.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * The GDPR work of phase 9 against the real API (`inject`, without opening a port) and
 * Postgres: the export comes out whole even when there are more messages than a batch, and
 * deleting the account leaves what it has to leave and removes what it has to remove.
 *
 * Needs the infrastructure up (Postgres, Valkey and MinIO):
 *   docker compose -f infra/docker-compose.yml up -d
 */
let app: FastifyInstance;
// One IP per run: the login bucket is 5 every 15 minutes per IP.
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.9`;
const suffix = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

interface Person {
  cookie: string;
  id: bigint;
}

async function request(
  person: Person | null,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) {
  const response = await app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      'content-type': 'application/json',
      ...(person ? { cookie: person.cookie } : {}),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  return response;
}

function cookieOf(response: Awaited<ReturnType<typeof request>>): string {
  const header = response.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list.map((value) => value.split(';')[0]).join('; ');
}

async function anonymous(): Promise<Person> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signUp.statusCode).toBe(200);
  const cookie = cookieOf(signUp);
  const me = await request({ cookie, id: 0n }, 'GET', '/api/v1/users/@me');
  return { cookie, id: BigInt(me.json<{ id: string }>().id) };
}

async function registered(): Promise<Person & { email: string; password: string }> {
  const person = await anonymous();
  const s = suffix();
  const email = `rgpd${s}@ejemplo.com`;
  const password = 'una-contraseña-larga';
  const signUp = await request(person, 'POST', '/api/v1/users/@me/claim', {
    username: `rgpd${s}`,
    displayName: 'Probadora',
    email,
    password,
  });
  expect(signUp.statusCode).toBe(200);
  return { ...person, email, password };
}

/** A DM between two people, with its channel. */
async function dm(a: bigint, b: bigint): Promise<{ guildId: bigint; channelId: bigint }> {
  const guildId = generate();
  const channelId = generate();
  await db.insert(schema.guilds).values({ id: guildId, type: 'dm' });
  await db.insert(schema.channels).values({ id: channelId, guildId, type: 'text', name: 'dm' });
  await db.insert(schema.guildMembers).values([
    { guildId, userId: a },
    { guildId, userId: b },
  ]);
  return { guildId, channelId };
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await sql.end();
  valkey.disconnect();
});

describe('exporting the data', () => {
  it('everything comes out, in batches, as a JSON that reads whole', async () => {
    const ana = await registered();
    const luis = await anonymous();
    const { guildId, channelId } = await dm(ana.id, luis.id);

    // More messages than a batch (500), so the cursor has to go round.
    const ids: bigint[] = [];
    const rows = Array.from({ length: 1203 }, (_, i) => {
      const id = generate();
      ids.push(id);
      return { id, channelId, guildId, authorId: ana.id, content: `mensaje ${String(i)}` };
    });
    for (let i = 0; i < rows.length; i += 400) {
      await db.insert(schema.messages).values(rows.slice(i, i + 400));
    }
    // One from Luis: it isn't Ana's and must not come out.
    await db
      .insert(schema.messages)
      .values({ id: generate(), channelId, guildId, authorId: luis.id, content: 'de luis' });
    // A tombstone that kept its text (deleted before 0.0.22): it comes out without it.
    const tombstone = generate();
    await db.insert(schema.messages).values({
      id: tombstone,
      channelId,
      guildId,
      authorId: ana.id,
      content: 'deleted before 0.0.22',
      deletedAt: new Date(),
    });
    await db
      .insert(schema.reactions)
      .values({ messageId: ids[0] ?? 0n, userId: ana.id, emoji: '👍' });
    await db.insert(schema.attachments).values({
      id: generate(),
      messageId: ids[1] ?? 0n,
      uploaderId: ana.id,
      filename: 'foto.png',
      contentType: 'image/png',
      sizeBytes: 10,
      r2Key: `adjuntos/prueba/${suffix()}.png`,
    });

    const response = await request(ana, 'GET', '/api/v1/users/@me/export');
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toMatch(/attachment; filename="klang-data-/);

    const data = response.json<{
      format: string;
      version: number;
      profile: { id: string; email: string | null };
      messages: {
        id: string;
        content: string;
        deletedAt: string | null;
        channel: { name: string | null };
      }[];
      reactions: { emoji: string }[];
      attachments: { url: string; name: string }[];
      memberships: { type: string }[];
      sessions: unknown[];
    }>();
    expect(data.format).toBe('klang-export');
    expect(data.version).toBe(2);
    expect(data.profile.id).toBe(ana.id.toString());
    expect(data.profile.email).toBe(ana.email);
    expect(data.messages).toHaveLength(1204);
    expect(new Set(data.messages.map((m) => m.id)).size).toBe(1204);
    expect(data.messages.some((m) => m.content === 'de luis')).toBe(false);
    const deleted = data.messages.find((m) => m.id === tombstone.toString());
    expect(deleted?.content).toBe('');
    expect(deleted?.deletedAt).not.toBeNull();
    expect(data.messages[0]?.channel.name).toBe('dm');
    expect(data.reactions).toEqual([expect.objectContaining({ emoji: '👍' })]);
    expect(data.attachments[0]?.name).toBe('foto.png');
    expect(data.attachments[0]?.url).toMatch(/^https?:\/\//);
    expect(data.memberships).toEqual([expect.objectContaining({ type: 'dm' })]);
    expect(data.sessions.length).toBeGreaterThan(0);
  }, 60_000);

  it('two a day, and the third waits', async () => {
    const ana = await anonymous();
    expect((await request(ana, 'GET', '/api/v1/users/@me/export')).statusCode).toBe(200);
    expect((await request(ana, 'GET', '/api/v1/users/@me/export')).statusCode).toBe(200);
    const third = await request(ana, 'GET', '/api/v1/users/@me/export');
    expect(third.statusCode).toBe(429);
    expect(third.headers['retry-after']).toBeDefined();
  }, 30_000);
});

describe('deleting the account', () => {
  it('an anonymous one confirms with their username and is deleted on the spot', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const { guildId, channelId } = await dm(ana.id, luis.id);
    const message = generate();
    await db
      .insert(schema.messages)
      .values({ id: message, channelId, guildId, authorId: ana.id, content: 'hola' });

    const wrong = await request(ana, 'POST', '/api/v1/users/@me/deletion', { username: 'otra' });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json<{ code: number }>().code).toBe(ErrorCode.INVALID_CREDENTIALS);

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, ana.id));
    const right = await request(ana, 'POST', '/api/v1/users/@me/deletion', {
      username: row?.username.toUpperCase(),
    });
    expect(right.statusCode).toBe(200);
    expect(right.json<{ scheduledFor: string | null }>().scheduledFor).toBeNull();

    // The session is no longer valid.
    expect((await request(ana, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);

    const [deleted] = await db.select().from(schema.users).where(eq(schema.users.id, ana.id));
    expect(deleted?.displayName).toBe('Deleted user');
    expect(deleted?.deletedAt).not.toBeNull();
    expect(deleted?.username).toMatch(/^deleted-/);
    expect(deleted?.email).toMatch(/@deleted\.invalid$/);

    // The message stays, without an author; and the DM still belongs to both.
    const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.id, message));
    expect(msg?.authorId).toBeNull();
    expect(msg?.content).toBe('hola');
    const members = await db
      .select()
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.guildId, guildId));
    expect(members).toHaveLength(2);
  }, 30_000);

  it('a registered one asks for the password, has 30 days and can come back for it', async () => {
    const ana = await registered();

    const wrong = await request(ana, 'POST', '/api/v1/users/@me/deletion', {
      password: 'no-es-esta',
    });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json<{ code: number }>().code).toBe(ErrorCode.INVALID_CREDENTIALS);

    const before = Date.now();
    const right = await request(ana, 'POST', '/api/v1/users/@me/deletion', {
      password: ana.password,
    });
    expect(right.statusCode).toBe(200);
    const when = Date.parse(right.json<{ scheduledFor: string }>().scheduledFor);
    expect(when - before).toBeGreaterThan(29 * 86_400_000);
    expect(when - before).toBeLessThan(31 * 86_400_000);

    // All her sessions have been closed.
    expect((await request(ana, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);

    // She signs in again: the app lets her do nothing but see and cancel the deletion.
    const signIn = await request(null, 'POST', '/api/auth/sign-in/email', {
      email: ana.email,
      password: ana.password,
    });
    expect(signIn.statusCode).toBe(200);
    const other = { cookie: cookieOf(signIn), id: ana.id };

    const blocked = await request(other, 'GET', '/api/v1/users/@me');
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json<{ code: number }>().code).toBe(ErrorCode.ACCOUNT_PENDING_DELETION);
    expect((await request(other, 'POST', '/api/v1/gateway/ticket')).statusCode).toBe(403);

    const status = await request(other, 'GET', '/api/v1/users/@me/deletion');
    expect(status.json<{ scheduledFor: string | null }>().scheduledFor).not.toBeNull();

    expect((await request(other, 'DELETE', '/api/v1/users/@me/deletion')).statusCode).toBe(204);
    expect((await request(other, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
  }, 30_000);

  it('does not allow it if she owns a server with more people', async () => {
    const ana = await registered();
    const luis = await anonymous();
    const created = await request(ana, 'POST', '/api/v1/guilds', { name: 'La cueva' });
    expect(created.statusCode).toBe(201);
    const guildId = BigInt(created.json<{ id: string }>().id);
    await db.insert(schema.guildMembers).values({ guildId, userId: luis.id });

    const attempt = await request(ana, 'POST', '/api/v1/users/@me/deletion', {
      password: ana.password,
    });
    expect(attempt.statusCode).toBe(409);
    const body = attempt.json<{ code: number; details: { servers: { name: string }[] } }>();
    expect(body.code).toBe(ErrorCode.ACCOUNT_OWNS_SERVERS);
    expect(body.details.servers).toEqual([expect.objectContaining({ name: 'La cueva' })]);
  }, 30_000);

  it('when the deadline passes, the purge takes her out of everything, deletes her empty server and hands over her group', async () => {
    const ana = await registered();
    const luis = await anonymous();
    const created = await request(ana, 'POST', '/api/v1/guilds', { name: 'Sola' });
    const serverId = BigInt(created.json<{ id: string }>().id);
    const { guildId: dmId } = await dm(ana.id, luis.id);
    await db.insert(schema.relationships).values([
      { userId: ana.id, targetId: luis.id, type: 'friend' },
      { userId: luis.id, targetId: ana.id, type: 'friend' },
    ]);
    // A group of hers with Luis in it: it passes to Luis (docs/02, group owner).
    const groupId = generate();
    await db.insert(schema.guilds).values({ id: groupId, type: 'group', ownerId: ana.id });
    await db.insert(schema.guildMembers).values([
      { guildId: groupId, userId: ana.id },
      { guildId: groupId, userId: luis.id },
    ]);
    await db
      .insert(schema.channels)
      .values({ id: generate(), guildId: groupId, type: 'text', name: 'grupo' });

    expect(
      (await request(ana, 'POST', '/api/v1/users/@me/deletion', { password: ana.password }))
        .statusCode,
    ).toBe(200);
    // The deadline is brought forward, as if the 30 days had passed.
    await db
      .update(schema.users)
      .set({ deletionScheduledFor: new Date(Date.now() - 1000) })
      .where(eq(schema.users.id, ana.id));

    expect(await purgeDueAccounts()).toBeGreaterThanOrEqual(1);

    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, ana.id));
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.deletionScheduledFor).toBeNull();
    expect(row?.displayName).toBe('Deleted user');

    const server = await db.select().from(schema.guilds).where(eq(schema.guilds.id, serverId));
    expect(server).toHaveLength(0);

    const [group] = await db.select().from(schema.guilds).where(eq(schema.guilds.id, groupId));
    expect(group?.ownerId).toBe(luis.id);

    const inTheDm = await db
      .select()
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, dmId), eq(schema.guildMembers.userId, ana.id)));
    expect(inTheDm).toHaveLength(1);

    const relationships = await db
      .select()
      .from(schema.relationships)
      .where(eq(schema.relationships.targetId, ana.id));
    expect(relationships).toHaveLength(0);
    const accounts = await db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.userId, ana.id));
    expect(accounts).toHaveLength(0);

    // And she can't sign in again.
    const signIn = await request(null, 'POST', '/api/auth/sign-in/email', {
      email: ana.email,
      password: ana.password,
    });
    expect(signIn.statusCode).not.toBe(200);
  }, 30_000);
});

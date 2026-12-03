import { eq, inArray, schema, serverIdsOf } from '@klang/db';
import { generate } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { railOrderChanges } from './rail-order.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * The rail order (docs/02, `rail_position`): the pure rule, and the route against the real
 * API (`inject`) and Postgres, with its notice through the gateway. Needs the
 * infrastructure up, like account.test.ts.
 */
describe('railOrderChanges', () => {
  const current = [
    { guildId: '1', railPosition: 0 },
    { guildId: '2', railPosition: 1 },
    { guildId: '3', railPosition: null },
  ];

  it('numbers the list and only touches what changes', () => {
    const { changes, order } = railOrderChanges(current, ['3', '1', '2']);
    expect(order).toEqual(['3', '1', '2']);
    expect(changes).toEqual([
      { guildId: '1', railPosition: 1 },
      { guildId: '2', railPosition: 2 },
      { guildId: '3', railPosition: 0 },
    ]);
  });

  it('what is not yours is ignored and yours that is missing goes back to the top (NULL)', () => {
    const { changes, order } = railOrderChanges(current, ['2', '99', '1']);
    expect(order).toEqual(['2', '1']);
    expect(changes).toEqual([
      { guildId: '1', railPosition: 1 },
      { guildId: '2', railPosition: 0 },
    ]);
  });

  it('the same order writes nothing', () => {
    expect(railOrderChanges(current, ['1', '2']).changes).toEqual([]);
  });
});

let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.9`;

interface Person {
  cookie: string;
  id: bigint;
}

function request(person: Person | null, method: 'PUT', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(person ? { cookie: person.cookie } : {}),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function anonymous(): Promise<Person> {
  const signUp = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/anonymous',
    remoteAddress: ip,
    headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
    payload: '{}',
  });
  expect(signUp.statusCode).toBe(200);
  const header = signUp.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await app.inject({
    method: 'GET',
    url: '/api/v1/users/@me',
    remoteAddress: ip,
    headers: { origin: env.WEB_ORIGIN, cookie },
  });
  return { cookie, id: BigInt(me.json<{ id: string }>().id) };
}

/** Servers set up by hand: an anonymous account can't create them through the API. */
const created: bigint[] = [];
async function server(owner: bigint, members: readonly bigint[], minutesAgo: number) {
  const id = generate();
  created.push(id);
  await db.insert(schema.guilds).values({ id, type: 'server', name: 'Prueba', ownerId: owner });
  await db.insert(schema.guildMembers).values(
    members.map((userId) => ({
      guildId: id,
      userId,
      joinedAt: new Date(Date.now() - minutesAgo * 60_000),
    })),
  );
  return id;
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
});

afterAll(async () => {
  if (created.length > 0) await db.delete(schema.guilds).where(inArray(schema.guilds.id, created));
  await app.close();
});

describe('PUT /users/@me/guild-positions', () => {
  it('saves your order, tells your sessions and READY comes out that way', async () => {
    const ana = await anonymous();
    const other = await anonymous();
    const old = await server(ana.id, [ana.id], 30);
    const middle = await server(ana.id, [ana.id], 20);
    const newest = await server(ana.id, [ana.id], 10);
    const foreign = await server(other.id, [other.id], 5);

    // Unplaced, the most recent on top.
    expect(await serverIdsOf(db, ana.id)).toEqual([newest, middle, old]);

    const notices: unknown[] = [];
    const listener = valkey.duplicate();
    await listener.subscribe(`user:${ana.id.toString()}`);
    listener.on('message', (_channel: string, message: string) => {
      notices.push(JSON.parse(message));
    });

    const response = await request(ana, 'PUT', '/api/v1/users/@me/guild-positions', {
      guildIds: [old, foreign, newest, middle].map(String),
    });
    expect(response.statusCode).toBe(200);
    // The foreign one doesn't count: it isn't hers.
    const order = [old, newest, middle].map(String);
    expect(response.json()).toEqual({ guildIds: order });
    expect(await serverIdsOf(db, ana.id)).toEqual([old, newest, middle]);

    // One she joins later goes on top without moving the rest.
    const justJoined = await server(other.id, [other.id, ana.id], 0);
    expect(await serverIdsOf(db, ana.id)).toEqual([justJoined, old, newest, middle]);
    // And the other person's order hasn't been touched.
    const [theirs] = await db
      .select({ railPosition: schema.guildMembers.railPosition })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, other.id))
      .limit(1);
    expect(theirs?.railPosition).toBeNull();

    await expect.poll(() => notices.length).toBe(1);
    expect(notices[0]).toEqual({
      event: 'USER_GUILD_POSITIONS_UPDATE',
      data: { guildIds: order },
    });
    await listener.quit();
  });

  it('duplicates, ids that are not ids or no session: rejected', async () => {
    const ana = await anonymous();
    const duplicate = await request(ana, 'PUT', '/api/v1/users/@me/guild-positions', {
      guildIds: ['1', '1'],
    });
    expect(duplicate.statusCode).toBe(400);
    const weird = await request(ana, 'PUT', '/api/v1/users/@me/guild-positions', {
      guildIds: ['hola'],
    });
    expect(weird.statusCode).toBe(400);
    const noSession = await request(null, 'PUT', '/api/v1/users/@me/guild-positions', {
      guildIds: [],
    });
    expect(noSession.statusCode).toBe(401);
  });
});

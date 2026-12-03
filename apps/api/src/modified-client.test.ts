import { eq, inArray, schema } from '@klang/db';
import {
  modifiedClientCursor,
  type AdminModifiedClientRow,
  type AdminPage,
  type AdminUserDetail,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';

/**
 * Modified clients (docs/02, modified clients; docs/09) against the real API (`inject`)
 * and Postgres: the route that records it (session, closed list, limit) and what the admin
 * panel sees. Needs the infrastructure up, like notas.test.ts. It only cleans up its own: its
 * rows in `modified_clients` and in `staff_members`.
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.12`;
const ROUTE = '/api/v1/users/@me/modified-client';
const LIST = '/api/admin/v1/modified-clients';

interface Person {
  cookie: string;
  id: bigint;
}

const created: bigint[] = [];

function request(
  person: Person | null,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  origin: string = env.WEB_ORIGIN,
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin,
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
  const me = await request({ cookie, id: 0n }, 'GET', '/api/v1/users/@me');
  const person = { cookie, id: BigInt(me.json<{ id: string }>().id) };
  created.push(person.id);
  return person;
}

/** Staff (moderator, with 2FA on): just enough for `requireStaff`. */
async function staffMember(): Promise<Person> {
  const person = await anonymous();
  await db.insert(schema.staffMembers).values({ userId: person.id, role: 'moderator' });
  await db
    .update(schema.users)
    .set({ twoFactorEnabled: true })
    .where(eq(schema.users.id, person.id));
  // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, person.id));
  return person;
}

async function rowOf(person: Person) {
  const [row] = await db
    .select()
    .from(schema.modifiedClients)
    .where(eq(schema.modifiedClients.userId, person.id))
    .limit(1);
  return row;
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
});

afterAll(async () => {
  if (created.length > 0) {
    await db.delete(schema.modifiedClients).where(inArray(schema.modifiedClients.userId, created));
    await db.delete(schema.staffMembers).where(inArray(schema.staffMembers.userId, created));
  }
  await app.close();
});

describe('reporting a modified client', () => {
  it('without a session, 401', async () => {
    const response = await request(null, 'POST', ROUTE, { signals: ['klangcord_flag'] });
    expect(response.statusCode).toBe(401);
  });

  it('only signals from the closed list, at least one, without repeats and without extra fields: otherwise, 400', async () => {
    const ana = await anonymous();
    const bad: unknown[] = [
      { signals: ['otra_cosa'] },
      { signals: ['klangcord_flag', 'fetch_patched'] },
      { signals: [] },
      { signals: ['klangcord_flag', 'klangcord_flag'] },
      { signals: ['klangcord_flag'], version: '0.0.14' },
      { signals: 'klangcord_flag' },
      {},
    ];
    for (const body of bad) {
      const response = await request(ana, 'POST', ROUTE, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await rowOf(ana)).toBeUndefined();
  });

  it('records it and, on seeing it again, updates the date and the signals', async () => {
    const ana = await anonymous();
    const first = await request(ana, 'POST', ROUTE, {
      signals: ['klangcord_flag', 'klangcord_pill'],
    });
    expect(first.statusCode).toBe(204);
    const before = await rowOf(ana);
    expect(before?.signals).toEqual(['klangcord_flag', 'klangcord_pill']);
    expect(before?.firstSeenAt.getTime()).toBe(before?.lastSeenAt.getTime());

    await new Promise((done) => setTimeout(done, 20));
    const second = await request(ana, 'POST', ROUTE, { signals: ['json_parse_patched'] });
    expect(second.statusCode).toBe(204);
    const after = await rowOf(ana);
    expect(after?.signals).toEqual(['json_parse_patched']);
    expect(after?.firstSeenAt.getTime()).toBe(before?.firstSeenAt.getTime());
    expect(after?.lastSeenAt.getTime()).toBeGreaterThan(before?.lastSeenAt.getTime() ?? 0);
  });

  it('with a per-person limit: 10 per hour', async () => {
    const ana = await anonymous();
    for (let i = 0; i < 10; i++) {
      expect((await request(ana, 'POST', ROUTE, { signals: ['klangcord_theme'] })).statusCode).toBe(
        204,
      );
    }
    const another = await request(ana, 'POST', ROUTE, { signals: ['klangcord_theme'] });
    expect(another.statusCode).toBe(429);
  });
});

describe('modified clients in the admin panel', () => {
  it('the staff sees them from the most recent last time to the oldest, by cursor; outside the staff, 403', async () => {
    const moderator = await staffMember();
    const luis = await anonymous();
    const eva = await anonymous();
    expect((await request(luis, 'POST', ROUTE, { signals: ['klangcord_flag'] })).statusCode).toBe(
      204,
    );
    await new Promise((done) => setTimeout(done, 5));
    expect(
      (await request(eva, 'POST', ROUTE, { signals: ['rtc_set_parameters_patched'] })).statusCode,
    ).toBe(204);

    expect((await request(luis, 'GET', LIST, undefined, env.ADMIN_ORIGIN)).statusCode).toBe(403);

    const page = await request(moderator, 'GET', LIST, undefined, env.ADMIN_ORIGIN);
    expect(page.statusCode).toBe(200);
    const { items } = page.json<AdminPage<AdminModifiedClientRow>>();
    const ids = items.map((row) => row.id);
    // Eva was seen later: she goes before Luis (there may be others from other tests ahead).
    expect(ids.indexOf(eva.id.toString())).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(eva.id.toString())).toBeLessThan(ids.indexOf(luis.id.toString()));
    const evas = items.find((row) => row.id === eva.id.toString());
    expect(evas?.signals).toEqual(['rtc_set_parameters_patched']);
    expect(evas?.lastSeenAt).toEqual(expect.any(String));

    // From Eva's cursor, she no longer shows up and Luis does.
    const evaRow = await rowOf(eva);
    if (!evaRow) throw new Error('Eva’s row is missing');
    const cursor = modifiedClientCursor(evaRow);
    const next = await request(
      moderator,
      'GET',
      `${LIST}?before=${cursor}`,
      undefined,
      env.ADMIN_ORIGIN,
    );
    expect(next.statusCode).toBe(200);
    const after = next.json<AdminPage<AdminModifiedClientRow>>().items.map((f) => f.id);
    expect(after).not.toContain(eva.id.toString());
    expect(after).toContain(luis.id.toString());

    // A cursor without the right shape, 400.
    const bad = await request(moderator, 'GET', `${LIST}?before=123`, undefined, env.ADMIN_ORIGIN);
    expect(bad.statusCode).toBe(400);
  });

  it('the account’s profile says whether its client was seen modified and when', async () => {
    const moderator = await staffMember();
    const ana = await anonymous();
    const clean = await request(
      moderator,
      'GET',
      `/api/admin/v1/users/${ana.id.toString()}`,
      undefined,
      env.ADMIN_ORIGIN,
    );
    expect(clean.json<AdminUserDetail>().modifiedClient).toBeNull();

    await request(ana, 'POST', ROUTE, { signals: ['klangcord_pill', 'get_display_media_patched'] });
    const profile = await request(
      moderator,
      'GET',
      `/api/admin/v1/users/${ana.id.toString()}`,
      undefined,
      env.ADMIN_ORIGIN,
    );
    const { modifiedClient: modifiedClient } = profile.json<AdminUserDetail>();
    expect(modifiedClient?.signals).toEqual(['klangcord_pill', 'get_display_media_patched']);
    expect(modifiedClient?.lastSeenAt).toBe((await rowOf(ana))?.lastSeenAt.toISOString());
  });
});

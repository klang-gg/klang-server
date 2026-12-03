import { and, eq, schema } from '@klang/db';
import { NOTE_MAX_LENGTH } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Personal notes (docs/02, `user_notes`) against the real API (`inject`) and Postgres,
 * with their notice through the gateway. What matters: nobody reads someone else's notes,
 * the person the note is about gets nothing, empty means delete, and the limits. Needs
 * the infrastructure up, like account.test.ts.
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.11`;

interface Person {
  cookie: string;
  id: bigint;
}

function request(
  person: Person | null,
  method: 'GET' | 'PUT' | 'POST',
  url: string,
  body?: unknown,
) {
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

const route = (person: Person | bigint | string) =>
  `/api/v1/users/@me/notes/${typeof person === 'object' ? person.id.toString() : String(person)}`;

/** What arrives through a person's channel (what the gateway hands out to their sessions). */
async function listen(person: Person) {
  const events: { event: string; data: unknown }[] = [];
  const listener = valkey.duplicate();
  await listener.subscribe(`user:${person.id.toString()}`);
  listener.on('message', (_channel: string, message: string) => {
    events.push(JSON.parse(message) as { event: string; data: unknown });
  });
  return {
    notes: () => events.filter((event) => event.event === 'USER_NOTE_UPDATE'),
    close: () => listener.quit(),
  };
}

async function rowOf(owner: Person, target: Person) {
  const [row] = await db
    .select()
    .from(schema.userNotes)
    .where(and(eq(schema.userNotes.ownerId, owner.id), eq(schema.userNotes.targetId, target.id)))
    .limit(1);
  return row;
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('personal notes', () => {
  it('save, read and notify only the sessions of whoever writes it', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const anaEvents = await listen(ana);
    const luisEvents = await listen(luis);

    expect((await request(ana, 'GET', route(luis))).json()).toEqual({ note: null });

    const saved = await request(ana, 'PUT', route(luis), { note: '  el de la bici  ' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ note: 'el de la bici' });
    expect((await request(ana, 'GET', route(luis))).json()).toEqual({ note: 'el de la bici' });
    expect((await rowOf(ana, luis))?.note).toBe('el de la bici');

    await expect.poll(() => anaEvents.notes().length).toBe(1);
    expect(anaEvents.notes()[0]).toEqual({
      event: 'USER_NOTE_UPDATE',
      data: { userId: luis.id.toString(), note: 'el de la bici' },
    });

    // Luis doesn't see Ana's note about him: his own about Ana and about himself are empty.
    expect((await request(luis, 'GET', route(ana))).json()).toEqual({ note: null });
    expect((await request(luis, 'GET', route(luis))).json()).toEqual({ note: null });

    // The same one again neither writes nor notifies; changing it does.
    const before = (await rowOf(ana, luis))?.updatedAt;
    expect((await request(ana, 'PUT', route(luis), { note: 'el de la bici' })).statusCode).toBe(
      200,
    );
    expect((await rowOf(ana, luis))?.updatedAt).toEqual(before);
    await request(ana, 'PUT', route(luis), { note: 'el de la bici roja' });
    await expect.poll(() => anaEvents.notes().length).toBe(2);

    // Nothing reached Luis at any point.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(luisEvents.notes()).toEqual([]);
    await anaEvents.close();
    await luisEvents.close();
  });

  it("empty (or only spaces) deletes it, and deleting what isn't there doesn't notify", async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    await request(ana, 'PUT', route(luis), { note: 'algo' });
    const anaEvents = await listen(ana);

    const deleted = await request(ana, 'PUT', route(luis), { note: ' \n ' });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ note: null });
    expect(await rowOf(ana, luis)).toBeUndefined();
    await expect
      .poll(() => anaEvents.notes())
      .toEqual([{ event: 'USER_NOTE_UPDATE', data: { userId: luis.id.toString(), note: null } }]);

    expect((await request(ana, 'PUT', route(luis), { note: '' })).json()).toEqual({ note: null });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(anaEvents.notes()).toHaveLength(1);
    await anaEvents.close();
  });

  it('about oneself, too (like Discord)', async () => {
    const ana = await anonymous();
    expect((await request(ana, 'PUT', route(ana), { note: 'yo' })).json()).toEqual({ note: 'yo' });
    expect((await request(ana, 'GET', route(ana))).json()).toEqual({ note: 'yo' });
  });

  it("each one reads their own: two people's notes about the same person don't mix", async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const eva = await anonymous();
    await request(ana, 'PUT', route(eva), { note: 'de Ana' });
    await request(luis, 'PUT', route(eva), { note: 'de Luis' });
    expect((await request(ana, 'GET', route(eva))).json()).toEqual({ note: 'de Ana' });
    expect((await request(luis, 'GET', route(eva))).json()).toEqual({ note: 'de Luis' });
    expect((await request(eva, 'GET', route(eva))).json()).toEqual({ note: null });
  });

  it("someone who doesn't exist, 404; malformed, 400; without a session, 401", async () => {
    const ana = await anonymous();
    const nobody = '1';
    expect((await request(ana, 'GET', route(nobody))).statusCode).toBe(404);
    expect((await request(ana, 'PUT', route(nobody), { note: 'hola' })).statusCode).toBe(404);
    expect((await request(ana, 'PUT', route(nobody), { note: '' })).statusCode).toBe(404);

    const luis = await anonymous();
    const tooLong = 'a'.repeat(NOTE_MAX_LENGTH + 1);
    expect((await request(ana, 'PUT', route(luis), { note: tooLong })).statusCode).toBe(400);
    expect(
      (await request(ana, 'PUT', route(luis), { note: 'a'.repeat(NOTE_MAX_LENGTH) })).statusCode,
    ).toBe(200);
    expect((await request(ana, 'PUT', route(luis), { note: 'x', otra: 1 })).statusCode).toBe(400);
    expect((await request(ana, 'PUT', route(luis), { note: 'mal\u0000' })).statusCode).toBe(400);
    expect((await request(ana, 'PUT', route(luis), {})).statusCode).toBe(400);
    expect((await request(ana, 'GET', route('hola'))).statusCode).toBe(400);
    expect((await request(ana, 'GET', route('99999999999999999999'))).statusCode).toBe(400);

    expect((await request(null, 'GET', route(luis))).statusCode).toBe(401);
    expect((await request(null, 'PUT', route(luis), { note: 'x' })).statusCode).toBe(401);
  });

  it('saving has its limit: 30 per minute and person', async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      statuses.push(
        (await request(ana, 'PUT', route(luis), { note: `nota ${String(i)}` })).statusCode,
      );
    }
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
    // It's Ana's: Luis can still do it.
    expect((await request(luis, 'PUT', route(ana), { note: 'hola' })).statusCode).toBe(200);
  });

  it("they go in the export (GDPR), and deleting the account removes one's own and not the others'", async () => {
    const ana = await anonymous();
    const luis = await anonymous();
    await request(ana, 'PUT', route(luis), { note: 'el de la bici' });
    await request(luis, 'PUT', route(ana), { note: 'la del curro' });

    const exported = await request(ana, 'GET', '/api/v1/users/@me/export');
    expect(exported.statusCode).toBe(200);
    const data = exported.json<{
      notes: { userId: string; note: string; updatedAt: string }[];
    }>();
    expect(data.notes.map(({ userId, note }) => ({ userId, note }))).toEqual([
      { userId: luis.id.toString(), note: 'el de la bici' },
    ]);
    expect(Number.isNaN(Date.parse(data.notes[0]?.updatedAt ?? ''))).toBe(false);

    // An anonymous account is deleted on the spot, by typing its username.
    const [row] = await db
      .select({ username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, ana.id));
    const deletion = await request(ana, 'POST', '/api/v1/users/@me/deletion', {
      username: row?.username,
    });
    expect(deletion.statusCode).toBe(200);

    expect(await rowOf(ana, luis)).toBeUndefined();
    // Luis's about Ana is Luis's: it stays, and he still sees it.
    expect((await rowOf(luis, ana))?.note).toBe('la del curro');
    expect((await request(luis, 'GET', route(ana))).json()).toEqual({ note: 'la del curro' });
  });
});

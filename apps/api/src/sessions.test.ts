import { ErrorCode, type OpenSession } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { sql } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Open sessions (sesiones.ts) against the real API (`inject`) and Postgres: the list puts
 * this device's first and never the token; closing one invalidates it and tells the
 * gateway to cut its connections; "all the others" leaves only this one; someone else's
 * doesn't exist for you; and there's validation and a cap.
 *
 * Cutting the connections is tested by the gateway (`status.test.ts`) and, end to end, by
 * the e2e `open-sessions.spec.ts`.
 *
 * Needs the infrastructure up (Postgres, Valkey and MinIO).
 */
let app: FastifyInstance;
const suffix = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
/** A new IP per sign-in request: the login bucket is 5 every 15 min per IP. */
const newIp = () =>
  `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250) + 1)}`;
const IP = newIp();

const CHROME_ON_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const APP_ON_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Klang/0.0.15 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36';

interface Person {
  cookie: string;
  id: bigint;
  email: string;
}

async function request(
  cookie: string | null,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  options: { body?: unknown; userAgent?: string; ip?: string } = {},
) {
  return app.inject({
    method,
    url,
    remoteAddress: options.ip ?? IP,
    headers: {
      origin: env.WEB_ORIGIN,
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie === null ? {} : { cookie }),
      ...(options.userAgent === undefined ? {} : { 'user-agent': options.userAgent }),
    },
    ...(options.body === undefined ? {} : { payload: JSON.stringify(options.body) }),
  });
}

function cookieOf(response: Awaited<ReturnType<typeof request>>): string {
  const header = response.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list.map((value) => value.split(';')[0]).join('; ');
}

const PASSWORD = 'una-contraseña-larga';

/** A registered account, with its first session from Chrome on Windows. */
async function registered(): Promise<Person> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {
    body: {},
    userAgent: CHROME_ON_WINDOWS,
  });
  expect(signUp.statusCode).toBe(200);
  const cookie = cookieOf(signUp);
  const me = await request(cookie, 'GET', '/api/v1/users/@me');
  const s = suffix();
  const email = `ses${s}@ejemplo.com`;
  const claim = await request(cookie, 'POST', '/api/v1/users/@me/claim', {
    body: { username: `ses${s}`, displayName: 'Probadora', email, password: PASSWORD },
  });
  expect(claim.statusCode).toBe(200);
  return { cookie, id: BigInt(me.json<{ id: string }>().id), email };
}

/** Another session of the same account, as if from another device. */
async function otherDevice(person: Person, userAgent = APP_ON_MAC): Promise<string> {
  const signIn = await request(null, 'POST', '/api/auth/sign-in/email', {
    body: { email: person.email, password: PASSWORD },
    userAgent,
    ip: newIp(),
  });
  expect(signIn.statusCode).toBe(200);
  return cookieOf(signIn);
}

async function list(cookie: string): Promise<OpenSession[]> {
  const response = await request(cookie, 'GET', '/api/v1/users/@me/sessions');
  expect(response.statusCode).toBe(200);
  return response.json<OpenSession[]>();
}

async function emptyBucket(person: Person): Promise<void> {
  await valkey.del(`rl:sessions:${person.id.toString()}`);
}

/** The last `SESSIONS_REVOKED` the API published on the person's channel. */
function gatewayNotice(publish: { mock: { calls: unknown[][] } }, person: Person): unknown {
  const call = publish.mock.calls
    .filter(([channel]) => channel === `user:${person.id.toString()}`)
    .map(([, message]) => JSON.parse(String(message)) as { event: string; data: unknown })
    .findLast((message) => message.event === 'SESSIONS_REVOKED');
  return call?.data;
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

describe('the list of open sessions', () => {
  it("puts this device's first, with the device parsed and never the token", async () => {
    const ana = await registered();
    const onMac = await otherDevice(ana);

    const response = await request(onMac, 'GET', '/api/v1/users/@me/sessions');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).not.toMatch(/token/i);

    const sessions = response.json<OpenSession[]>();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      current: true,
      device: 'desktop-app',
      browser: null,
      os: 'macOS',
    });
    expect(sessions[1]).toMatchObject({
      current: false,
      device: 'computer',
      browser: 'Chrome',
      os: 'Windows',
      ipAddress: IP,
    });
    for (const session of sessions) {
      expect(Object.keys(session).sort()).toEqual(
        [
          'browser',
          'createdAt',
          'current',
          'device',
          'id',
          'ipAddress',
          'lastActiveAt',
          'os',
        ].sort(),
      );
      expect(Number.isNaN(Date.parse(session.lastActiveAt))).toBe(false);
    }

    // From the other device, its own is first.
    const fromWindows = await list(ana.cookie);
    expect(fromWindows[0]).toMatchObject({ current: true, browser: 'Chrome' });
  });

  it('a new sign-in tells the gateway the list changed (SESSIONS_UPDATE), with nothing in it', async () => {
    const ana = await registered();
    const publish = vi.spyOn(valkey, 'publish');
    await otherDevice(ana);
    const updates = publish.mock.calls
      .filter(([channel]) => channel === `user:${ana.id.toString()}`)
      .map(([, message]) => JSON.parse(String(message)) as { event: string; data: unknown })
      .filter((message) => message.event === 'SESSIONS_UPDATE');
    publish.mockRestore();
    expect(updates).toEqual([{ event: 'SESSIONS_UPDATE', data: {} }]);
  });

  it('without a session, 401', async () => {
    expect((await request(null, 'GET', '/api/v1/users/@me/sessions')).statusCode).toBe(401);
  });
});

describe('closing a session', () => {
  it('the other one stops working and the gateway is told which to cut', async () => {
    const ana = await registered();
    const onMac = await otherDevice(ana);
    const theirs = (await list(ana.cookie)).find((session) => !session.current);
    expect(theirs).toBeDefined();

    const publish = vi.spyOn(valkey, 'publish');
    const closed = await request(
      ana.cookie,
      'DELETE',
      `/api/v1/users/@me/sessions/${theirs?.id ?? ''}`,
    );
    expect(closed.statusCode).toBe(204);
    // Only that one, by its id: the other connections go on.
    expect(gatewayNotice(publish, ana)).toEqual({ sessionIds: [theirs?.id] });
    publish.mockRestore();
    // It's not signing out: this one keeps its cookie.
    expect(closed.headers['set-cookie']).toBeUndefined();

    expect((await request(onMac, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);
    expect((await request(ana.cookie, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
    expect(await list(ana.cookie)).toHaveLength(1);

    // Once closed, it doesn't exist.
    const again = await request(
      ana.cookie,
      'DELETE',
      `/api/v1/users/@me/sessions/${theirs?.id ?? ''}`,
    );
    expect(again.statusCode).toBe(404);
    expect(again.json()).toMatchObject({ code: ErrorCode.UNKNOWN_SESSION });
  });

  it("this device's one is signing out: it clears the cookie and stops working", async () => {
    const ana = await registered();
    const [mine] = await list(ana.cookie);
    expect(mine?.current).toBe(true);

    const publish = vi.spyOn(valkey, 'publish');
    const signOut = await request(
      ana.cookie,
      'DELETE',
      `/api/v1/users/@me/sessions/${mine?.id ?? ''}`,
    );
    expect(signOut.statusCode).toBe(204);
    expect(gatewayNotice(publish, ana)).toEqual({ sessionIds: [mine?.id] });
    publish.mockRestore();

    // The session cookie is emptied (it expires right away).
    const header = signOut.headers['set-cookie'];
    const cookies = Array.isArray(header) ? header : header ? [header] : [];
    expect(cookies.some((value) => value.includes('session_token=;'))).toBe(true);
    expect((await request(ana.cookie, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);
  });

  it("someone else's doesn't exist for you, and theirs stays", async () => {
    const ana = await registered();
    const luis = await registered();
    const [luisSession] = await list(luis.cookie);

    const attempt = await request(
      ana.cookie,
      'DELETE',
      `/api/v1/users/@me/sessions/${luisSession?.id ?? ''}`,
    );
    expect(attempt.statusCode).toBe(404);
    expect(attempt.json()).toMatchObject({ code: ErrorCode.UNKNOWN_SESSION });
    expect((await request(luis.cookie, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
    // And none of Luis's shows up in her list.
    expect((await list(ana.cookie)).map((session) => session.id)).not.toContain(luisSession?.id);
  });

  it('an id that is not a snowflake is a 400', async () => {
    const ana = await registered();
    const response = await request(ana.cookie, 'DELETE', '/api/v1/users/@me/sessions/no-es-un-id');
    expect(response.statusCode).toBe(400);
  });
});

describe('closing all the others', () => {
  it('leaves only this one, and the gateway cuts all the others', async () => {
    const ana = await registered();
    const onMac = await otherDevice(ana);
    const onPhone = await otherDevice(
      ana,
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
    );
    expect(await list(ana.cookie)).toHaveLength(3);
    const [mine] = await list(ana.cookie);

    const publish = vi.spyOn(valkey, 'publish');
    const response = await request(ana.cookie, 'DELETE', '/api/v1/users/@me/sessions');
    expect(response.statusCode).toBe(204);
    expect(gatewayNotice(publish, ana)).toEqual({ keepSessionId: mine?.id });
    publish.mockRestore();

    expect((await request(onMac, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);
    expect((await request(onPhone, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);
    expect(await list(ana.cookie)).toEqual([expect.objectContaining({ current: true })]);
  });
});

describe('the cap', () => {
  it('cuts off at 30 requests per minute', async () => {
    const ana = await registered();
    await emptyBucket(ana);
    for (let i = 0; i < 30; i++) {
      expect((await request(ana.cookie, 'GET', '/api/v1/users/@me/sessions')).statusCode).toBe(200);
    }
    const limited = await request(ana.cookie, 'DELETE', '/api/v1/users/@me/sessions');
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: ErrorCode.RATE_LIMITED });
    await emptyBucket(ana);
  });
});

import { eq, schema } from '@klang/db';
import { ErrorCode } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Changing the sign-in details (credentials.ts) against the real API (`inject`) and
 * Postgres: the current password is checked, 2FA is respected, the account's bucket cuts
 * off, signing out the other sessions signs them out, and the Better Auth bits that skipped
 * all this can no longer be called from outside.
 *
 * Needs the infrastructure up (Postgres, Valkey and MinIO).
 */
let app: FastifyInstance;
// One IP per run: the login bucket is 5 every 15 minutes per IP.
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.21`;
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
  return app.inject({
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

const PASSWORD = 'una-contraseña-larga';

async function registered(): Promise<Person & { email: string; username: string }> {
  const person = await anonymous();
  const s = suffix();
  const email = `cred${s}@ejemplo.com`;
  const username = `cred${s}`;
  const signUp = await request(person, 'POST', '/api/v1/users/@me/claim', {
    username,
    displayName: 'Probadora',
    email,
    password: PASSWORD,
  });
  expect(signUp.statusCode).toBe(200);
  return { ...person, email, username };
}

/** Signs in with email and password: another session, as on another device. */
async function signIn(email: string, password: string) {
  return request(null, 'POST', '/api/auth/sign-in/email', { email, password });
}

/** Empties someone's account bucket, so one test doesn't spend another's. */
async function emptyBucket(person: Person): Promise<void> {
  await valkey.del(`rl:account:${person.id.toString()}`);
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

describe('changing the password', () => {
  it('with the current one wrong, it says so and changes nothing', async () => {
    const ana = await registered();

    const wrong = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: 'no-es-esta',
      newPassword: 'la-nueva-contraseña',
    });
    expect(wrong.statusCode).toBe(403);
    const body = wrong.json<{ code: number; details: { password?: unknown } }>();
    expect(body.code).toBe(ErrorCode.INVALID_CREDENTIALS);
    // The client says it through the field and the code; the text, in English, is for the logs.
    expect(typeof body.details.password).toBe('string');
    // The old one still works.
    expect((await signIn(ana.email, PASSWORD)).statusCode).toBe(200);
  });

  it('with the right one it changes, and signing out the other sessions leaves only this one', async () => {
    const ana = await registered();
    const otherDevice = { ...ana, cookie: cookieOf(await signIn(ana.email, PASSWORD)) };
    expect((await request(otherDevice, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
    const publish = vi.spyOn(valkey, 'publish');

    const ok = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: 'la-nueva-contraseña',
      revokeOtherSessions: true,
    });
    expect(ok.statusCode).toBe(204);

    // This device's session stays; the other one's doesn't.
    expect((await request(ana, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
    expect((await request(otherDevice, 'GET', '/api/v1/users/@me')).statusCode).toBe(401);
    // And the gateway finds out, to cut the connections of the signed-out sessions.
    const notice = publish.mock.calls.find(([channel]) => channel === `user:${ana.id.toString()}`);
    expect(JSON.parse(String(notice?.[1]))).toMatchObject({ event: 'SESSIONS_REVOKED' });
    publish.mockRestore();

    expect((await signIn(ana.email, PASSWORD)).statusCode).not.toBe(200);
    expect((await signIn(ana.email, 'la-nueva-contraseña')).statusCode).toBe(200);
  });

  it('without signing out the others, the others stay', async () => {
    const ana = await registered();
    const otherDevice = { ...ana, cookie: cookieOf(await signIn(ana.email, PASSWORD)) };

    const ok = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: 'la-nueva-contraseña',
    });
    expect(ok.statusCode).toBe(204);
    expect((await request(otherDevice, 'GET', '/api/v1/users/@me')).statusCode).toBe(200);
  });

  it('the new one can’t be the same, nor shorter than 8', async () => {
    const ana = await registered();
    const same = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: PASSWORD,
    });
    expect(same.statusCode).toBe(400);
    expect(typeof same.json<{ details: { newPassword?: unknown } }>().details.newPassword).toBe(
      'string',
    );

    const short = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: 'corta',
    });
    expect(short.statusCode).toBe(400);
  });

  it('with two-step verification, it asks for the code', async () => {
    const ana = await registered();
    await db
      .update(schema.users)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.users.id, ana.id));

    const noCode = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: 'la-nueva-contraseña',
    });
    expect(noCode.statusCode).toBe(403);
    expect(noCode.json()).toMatchObject({ code: ErrorCode.INVALID_TWO_FACTOR_CODE });

    const badCode = await request(ana, 'POST', '/api/v1/users/@me/password', {
      password: PASSWORD,
      newPassword: 'la-nueva-contraseña',
      code: '000000',
    });
    expect(badCode.statusCode).toBe(403);
    expect(badCode.json()).toMatchObject({ code: ErrorCode.INVALID_TWO_FACTOR_CODE });
  });

  it('an anonymous account has no password to change', async () => {
    const luis = await anonymous();
    const response = await request(luis, 'POST', '/api/v1/users/@me/password', {
      password: 'lo-que-sea',
      newPassword: 'la-nueva-contraseña',
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: ErrorCode.ACCOUNT_NOT_CLAIMED });
  });

  it('the account bucket cuts off at 10 attempts', async () => {
    const ana = await registered();
    await emptyBucket(ana);
    const attempt = () =>
      request(ana, 'POST', '/api/v1/users/@me/password', {
        password: 'probando-contraseñas',
        newPassword: 'la-nueva-contraseña',
      });

    for (let i = 0; i < 10; i++) expect((await attempt()).statusCode).toBe(403);
    const cutOff = await attempt();
    expect(cutOff.statusCode).toBe(429);
    expect(cutOff.json()).toMatchObject({ code: ErrorCode.RATE_LIMITED });
    await emptyBucket(ana);
  });

  it('the Better Auth routes that don’t ask for 2FA are closed', async () => {
    const ana = await registered();
    for (const [url, body] of [
      ['/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'otra-contraseña' }],
      ['/api/auth/change-email', { newEmail: `otro${suffix()}@ejemplo.com` }],
      ['/api/auth/update-user', { username: `otro${suffix()}`, image: 'https://x.invalid/a.png' }],
    ] as const) {
      expect((await request(ana, 'POST', url, body)).statusCode, url).toBe(404);
    }
  });
});

describe('changing the username', () => {
  it('with its rules, and a taken one is reported', async () => {
    const ana = await registered();
    const luis = await registered();

    const taken = await request(ana, 'PUT', '/api/v1/users/@me/username', {
      username: luis.username.toUpperCase(),
      password: PASSWORD,
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: ErrorCode.USERNAME_TAKEN });

    const invalid = await request(ana, 'PUT', '/api/v1/users/@me/username', {
      username: 'con espacios',
      password: PASSWORD,
    });
    expect(invalid.statusCode).toBe(400);

    const fresh = `Nuevo${suffix()}`;
    const ok = await request(ana, 'PUT', '/api/v1/users/@me/username', {
      username: fresh,
      password: PASSWORD,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json<{ username: string }>().username).toBe(fresh.toLowerCase());
  });
});

describe('changing the email', () => {
  it('doesn’t change until the link sent to the new one is opened', async () => {
    const ana = await registered();
    const fresh = `nuevo${suffix()}@ejemplo.com`;
    const log = vi.spyOn(logger, 'info');

    const requested = await request(ana, 'POST', '/api/v1/users/@me/email', {
      email: fresh,
      password: PASSWORD,
    });
    expect(requested.statusCode).toBe(204);
    const me = () => request(ana, 'GET', '/api/v1/users/@me');
    expect((await me()).json<{ email: string }>().email).toBe(ana.email);

    // Without an email provider, the link goes to the log (auth.ts, `deliverLink`).
    const link = log.mock.calls
      .map(([data]) => data as { email?: string; url?: string })
      .find((data) => data.email === fresh)?.url;
    log.mockRestore();
    expect(link).toBeDefined();

    const opened = await app.inject({
      method: 'GET',
      url: new URL(link ?? '').pathname + new URL(link ?? '').search,
    });
    expect(opened.statusCode).toBe(302);
    expect((await me()).json<{ email: string; emailVerified: boolean }>()).toMatchObject({
      email: fresh,
      emailVerified: true,
    });
  });

  it('with the wrong password, nothing', async () => {
    const ana = await registered();
    const wrong = await request(ana, 'POST', '/api/v1/users/@me/email', {
      email: `nuevo${suffix()}@ejemplo.com`,
      password: 'no-es-esta',
    });
    expect(wrong.statusCode).toBe(403);
  });
});

describe('what is seen of another person', () => {
  it('neither their email nor that they are invisible', async () => {
    const ana = await registered();
    const luis = await registered();
    await db.update(schema.users).set({ status: 'invisible' }).where(eq(schema.users.id, ana.id));

    // Luis sends Ana a friend request: his list shows Ana as he sees her.
    const friendRequest = await request(luis, 'POST', '/api/v1/users/@me/relationships', {
      username: ana.username,
    });
    expect(friendRequest.statusCode).toBeLessThan(300);
    const list = await request(luis, 'GET', '/api/v1/users/@me/relationships');
    const anaForLuis = list
      .json<{ user: { id: string; email: string | null; status: string } }[]>()
      .find((r) => r.user.id === ana.id.toString());
    expect(anaForLuis?.user).toMatchObject({ email: null, status: 'offline' });

    // She still sees herself with her email and her status.
    expect((await request(ana, 'GET', '/api/v1/users/@me')).json()).toMatchObject({
      email: ana.email,
      status: 'invisible',
    });
  });
});

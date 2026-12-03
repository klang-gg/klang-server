import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { sql } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * Password recovery end to end without an email provider (no `RESEND_API_KEY`, as in
 * development and CI): the link goes to the log, it gets opened, it leads to the form with
 * its token and the new password works to sign in. The old one doesn't. And resetting it
 * closes every session, in the gateway too.
 *
 * Needs the infrastructure up (Postgres and Valkey).
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.57`;

function request(method: 'GET' | 'POST', url: string, body?: unknown, cookie?: string) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      'content-type': 'application/json',
      ...(cookie === undefined ? {} : { cookie }),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const list = Array.isArray(header)
    ? (header as string[])
    : typeof header === 'string'
      ? [header]
      : [];
  return list.map((value) => value.split(';')[0]).join('; ');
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

describe('recovering the password without an email provider', () => {
  it('the link in the log leads to setting a new one, and it signs you in', async () => {
    const signUp = await request('POST', '/api/auth/sign-in/anonymous', {});
    const header = signUp.headers['set-cookie'];
    const cookie = (Array.isArray(header) ? header : [header ?? ''])
      .map((value) => value.split(';')[0])
      .join('; ');
    const s = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const email = `recupera${s}@ejemplo.com`;
    const claim = await request(
      'POST',
      '/api/v1/users/@me/claim',
      { username: `recupera${s}`, displayName: 'Recupera', email, password: 'la-contraseña-vieja' },
      cookie,
    );
    expect(claim.statusCode).toBe(200);

    const log = vi.spyOn(logger, 'info');
    const requested = await request('POST', '/api/auth/request-password-reset', {
      email,
      redirectTo: `${env.WEB_ORIGIN}/auth/reset-password`,
    });
    expect(requested.statusCode).toBe(200);
    const link = log.mock.calls
      .map(([data]) => data as { email?: string; kind?: string; url?: string })
      .find((data) => data.email === email && data.kind === 'reset-password')?.url;
    log.mockRestore();
    expect(link).toBeDefined();

    // Opening it redirects to the web form with the token.
    const opened = await request('GET', new URL(link ?? '').pathname + new URL(link ?? '').search);
    expect(opened.statusCode).toBe(302);
    const target = new URL(String(opened.headers.location));
    expect(`${target.origin}${target.pathname}`).toBe(`${env.WEB_ORIGIN}/auth/reset-password`);
    const token = target.searchParams.get('token');
    expect(token).toBeTruthy();

    const changed = await request('POST', '/api/auth/reset-password', {
      token,
      newPassword: 'la-contraseña-nueva',
    });
    expect(changed.statusCode).toBe(200);

    const withOld = await request('POST', '/api/auth/sign-in/email', {
      email,
      password: 'la-contraseña-vieja',
    });
    expect(withOld.statusCode).toBe(401);
    const withNew = await request('POST', '/api/auth/sign-in/email', {
      email,
      password: 'la-contraseña-nueva',
    });
    expect(withNew.statusCode).toBe(200);
  });
  it('resetting it closes every session, and the gateway cuts its connections', async () => {
    const signUp = await request('POST', '/api/auth/sign-in/anonymous', {});
    const cookie = cookieOf(signUp);
    const s = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const email = `cierra${s}@ejemplo.com`;
    const claim = await request(
      'POST',
      '/api/v1/users/@me/claim',
      { username: `cierra${s}`, displayName: 'Cierra', email, password: 'la-contraseña-vieja' },
      cookie,
    );
    expect(claim.statusCode).toBe(200);
    const id = (await request('GET', '/api/v1/users/@me', undefined, cookie)).json<{ id: string }>()
      .id;
    // Another session, like that of someone who got in without permission.
    const intruder = cookieOf(
      await request('POST', '/api/auth/sign-in/email', { email, password: 'la-contraseña-vieja' }),
    );
    expect((await request('GET', '/api/v1/users/@me', undefined, intruder)).statusCode).toBe(200);

    const log = vi.spyOn(logger, 'info');
    await request('POST', '/api/auth/request-password-reset', {
      email,
      redirectTo: `${env.WEB_ORIGIN}/auth/reset-password`,
    });
    const link = log.mock.calls
      .map(([data]) => data as { email?: string; kind?: string; url?: string })
      .find((data) => data.email === email && data.kind === 'reset-password')?.url;
    log.mockRestore();
    const opened = await request('GET', new URL(link ?? '').pathname + new URL(link ?? '').search);
    const token = new URL(String(opened.headers.location)).searchParams.get('token');

    const publish = vi.spyOn(valkey, 'publish');
    const changed = await request('POST', '/api/auth/reset-password', {
      token,
      newPassword: 'la-contraseña-nueva',
    });
    expect(changed.statusCode).toBe(200);
    const notices = publish.mock.calls
      .filter(([channel]) => channel === `user:${id}`)
      .map(([, message]) => JSON.parse(String(message)) as { event: string; data: unknown })
      .filter((message) => message.event === 'SESSIONS_REVOKED')
      .map((message) => message.data);
    publish.mockRestore();
    // None stays: the gateway closes all its connections with 4012. (The sessions Better Auth
    // deletes itself also announce theirs, one by one: auth.ts, `session.delete.after`.)
    expect(notices).toContainEqual({ keepSessionId: null });

    expect((await request('GET', '/api/v1/users/@me', undefined, cookie)).statusCode).toBe(401);
    expect((await request('GET', '/api/v1/users/@me', undefined, intruder)).statusCode).toBe(401);
  });
});

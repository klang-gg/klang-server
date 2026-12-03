import { GatewayEvent } from '@klang/protocol';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { sql } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * The account language (docs/00, languages) against the real API: when not chosen it
 * follows the device (null), only ours are valid, choosing one reaches all your sessions
 * (USER_SETTINGS_UPDATE) and the emails go out in the right language.
 *
 * Needs the infrastructure up (Postgres and Valkey).
 */
let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.31`;
const suffix = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

async function request(
  cookie: string | null,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

async function anonymous(): Promise<{ cookie: string; id: string }> {
  const signUp = await request(null, 'POST', '/api/auth/sign-in/anonymous', {});
  expect(signUp.statusCode).toBe(200);
  const header = signUp.headers['set-cookie'];
  const list = Array.isArray(header) ? header : header ? [header] : [];
  const cookie = list.map((value) => value.split(';')[0]).join('; ');
  const me = await request(cookie, 'GET', '/api/v1/users/@me');
  return { cookie, id: me.json<{ id: string }>().id };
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

describe('the account language', () => {
  it('when not chosen, follows the device', async () => {
    const { cookie } = await anonymous();
    const settings = await request(cookie, 'GET', '/api/v1/users/@me/settings');
    expect(settings.json<{ locale: unknown }>().locale).toBeNull();
  });

  it('one of ours can be chosen, null goes back to the device, and nothing else is valid', async () => {
    const { cookie } = await anonymous();
    const japanese = await request(cookie, 'PATCH', '/api/v1/users/@me/settings', { locale: 'ja' });
    expect(japanese.statusCode).toBe(200);
    expect(japanese.json<{ locale: unknown }>().locale).toBe('ja');

    for (const bad of ['es-ES', 'zh', 'klingon', '']) {
      const response = await request(cookie, 'PATCH', '/api/v1/users/@me/settings', {
        locale: bad,
      });
      expect(response.statusCode, bad).toBe(400);
    }

    const other = await request(cookie, 'PATCH', '/api/v1/users/@me/settings', { locale: null });
    expect(other.json<{ locale: unknown }>().locale).toBeNull();
  });

  it('choosing it is told to all your sessions', async () => {
    const { cookie, id } = await anonymous();
    const publish = vi.spyOn(valkey, 'publish');
    await request(cookie, 'PATCH', '/api/v1/users/@me/settings', { locale: 'pl' });
    const notice = publish.mock.calls
      .filter(([channel]) => String(channel).includes(id))
      .map(([, message]) => JSON.parse(String(message)) as { event: string; data: unknown })
      .find(({ event }) => event === GatewayEvent.USER_SETTINGS_UPDATE);
    publish.mockRestore();
    expect(notice?.data).toMatchObject({ userId: id, locale: 'pl' });
  });

  it('emails go out in the account language or in that of whoever requests them', async () => {
    const { cookie } = await anonymous();
    const s = suffix();
    const email = `idioma${s}@ejemplo.com`;
    const log = vi.spyOn(logger, 'info');
    // Signing up sends the email-confirmation one: with no language chosen, the request's.
    const signUp = await request(
      cookie,
      'POST',
      '/api/v1/users/@me/claim',
      { username: `idioma${s}`, displayName: 'Idioma', email, password: 'una-contraseña-larga' },
      { 'accept-language': 'de-DE,de;q=0.9' },
    );
    expect(signUp.statusCode).toBe(200);
    await request(cookie, 'PATCH', '/api/v1/users/@me/settings', { locale: 'fr' });
    // Asking for a new password: now the chosen one wins, whatever the request says.
    await request(
      null,
      'POST',
      '/api/auth/request-password-reset',
      { email, redirectTo: `${env.WEB_ORIGIN}/auth/reset-password` },
      { 'accept-language': 'ru' },
    );
    const emails = log.mock.calls
      .map(([data]) => data as { email?: string; kind?: string; locale?: string })
      .filter((data) => data.email === email);
    log.mockRestore();
    expect(emails.find((c) => c.kind === 'reset-password')?.locale).toBe('fr');
    expect(emails.find((c) => c.kind === 'verify-email')?.locale).toBe('de');
  });
});

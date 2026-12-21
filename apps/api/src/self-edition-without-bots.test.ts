import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A self-hosted install with bots off (`BOTS_ENABLED=false`, the default of a self install since
 * 0.0.31; docs/14). The environment is read on import, so it's set before loading anything (hence
 * the `import()`s, as self-edition.test, which has them on). What it checks: the web and the panel
 * are told there are no bots, in the requests they already make (`/api/v1/beta` and the panel's
 * `/me`, 0.0.32), and the portal refuses anyway.
 *
 * Needs the infrastructure up (Postgres and Valkey); not the running API.
 */
// What only Klang Cloud has, out of this process' environment (the .env of development has it):
// a self install refuses to start with it.
const CLOUD_ONLY = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'OVERTURE_PRESALE_FROM',
  'OVERTURE_PUBLIC_FROM',
  'OVERTURE_CLOSES_AT',
  'OVERTURE_SERVER_ID',
];
for (const name of CLOUD_ONLY) Reflect.deleteProperty(process.env, name);
const botsBefore = process.env['BOTS_ENABLED'];
process.env['KLANG_EDITION'] = 'self';
process.env['BOTS_ENABLED'] = 'false';
// The image proxy the API serves itself, at its own address.
process.env['IMAGE_PROXY_URL'] = 'http://localhost:3001/api/image-proxy';
process.env['IMAGE_PROXY_KEY'] = 'a-self-hosted-image-proxy-key-for-the-tests';

const { schema, eq } = await import('@klang/db');
const { ErrorCode } = await import('@klang/shared');
const { buildServer } = await import('./server.js');
const { env } = await import('./env.js');
const { db, sql } = await import('./db.js');
const { valkey } = await import('./valkey.js');

let app: FastifyInstance;
const ip = `198.51.100.${String(1 + Math.floor(Math.random() * 250))}`;
let cookie = '';

function call(method: 'GET' | 'POST', url: string, body?: unknown) {
  return app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: {
      origin: url.startsWith('/api/admin/') ? env.ADMIN_ORIGIN : env.WEB_ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  app = buildServer({ logLevel: 'warn' });
  await app.ready();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: ip,
    headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify({
      email: `self${suffix}@example.org`,
      password: 'a-long-enough-password',
      name: 'Self',
      username: `self${suffix}`,
    }),
  });
  expect(signup.statusCode).toBe(200);
  const setCookie = signup.headers['set-cookie'];
  cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ''])
    .map((line) => line.split(';')[0])
    .join('; ');
}, 30_000);

afterAll(async () => {
  await app.close();
  await sql.end();
  valkey.disconnect();
  delete process.env['KLANG_EDITION'];
  if (botsBefore === undefined) delete process.env['BOTS_ENABLED'];
  else process.env['BOTS_ENABLED'] = botsBefore;
});

describe('a self-hosted install without bots', () => {
  it('tells the sign-in screens there are none', async () => {
    const response = await call('GET', '/api/v1/beta');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ instance: { edition: 'self', bots: false } });
  });

  it('tells the panel there are none, in the /me it already asks for', async () => {
    const me = await call('GET', '/api/v1/users/@me');
    const userId = BigInt(me.json<{ id: string }>().id);
    await db.insert(schema.staffMembers).values({ userId, role: 'admin' });
    try {
      const response = await call('GET', '/api/admin/v1/me');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        role: 'admin',
        instance: { edition: 'self', billing: false, bots: false },
      });
    } finally {
      await db.delete(schema.staffMembers).where(eq(schema.staffMembers.userId, userId));
    }
  });

  it('refuses the portal all the same: what the panel hides, the server refuses', async () => {
    const created = await call('POST', '/api/v1/applications', { name: 'No bots here' });
    expect(created.statusCode).toBe(403);
    expect(created.json()).toMatchObject({ code: ErrorCode.NOT_A_BOT_DEVELOPER });
  });
});

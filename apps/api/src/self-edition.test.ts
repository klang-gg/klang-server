import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * A self-hosted install (`KLANG_EDITION=self`, Klang 0.0.30, docs/14) against the real API
 * (`inject`) and Postgres. The environment is read on import, so it's set before loading
 * anything (hence the `import()`s, as beta.test). What it checks: the routes that only exist in
 * Klang Cloud are gone (404), what the web is told before signing in, the plans as everyone's
 * with the limit the operator lowered, and the bots without their beta nor Cloud's terms.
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
process.env['KLANG_EDITION'] = 'self';
// Bots on, as the operator would turn them on (off when unset in a self install, 0.0.31): the
// install without them is self-edition-without-bots.test.
const botsBefore = process.env['BOTS_ENABLED'];
process.env['BOTS_ENABLED'] = 'true';
process.env['LIMIT_UPLOAD_MB'] = '10';
process.env['TERMS_URL'] = 'https://example.org/terms';
process.env['CONTACT_EMAIL'] = 'contact@example.test';
// The image proxy the API serves itself, at its own address.
process.env['IMAGE_PROXY_URL'] = 'http://localhost:3001/api/image-proxy';
process.env['IMAGE_PROXY_KEY'] = 'a-self-hosted-image-proxy-key-for-the-tests';

const { schema, eq } = await import('@klang/db');
const { buildServer } = await import('./server.js');
const { env } = await import('./env.js');
const { db, sql } = await import('./db.js');
const { valkey } = await import('./valkey.js');
const { getEntitlements, generate } = await import('@klang/shared');
const { imageProxyAddress } = await import('@klang/shared/image-proxy');
const { imageProxySignature } = await import('./image-proxy.js');
const { deleteObject, putObject } = await import('./storage.js');

const MB = 1024 * 1024;

let app: FastifyInstance;
const ip = `198.51.100.${String(1 + Math.floor(Math.random() * 250))}`;
let cookie = '';

function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) {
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
  // A registered account (bots need one), signed up as the web does.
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
  delete process.env['LIMIT_UPLOAD_MB'];
  delete process.env['TERMS_URL'];
});

describe('a self-hosted install', () => {
  it('tells the sign-in screens what it is, in the request they already make', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/beta', remoteAddress: ip });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      closed: false,
      instance: {
        edition: 'self',
        billing: false,
        discovery: false,
        email: expect.any(Boolean) as boolean,
        termsUrl: 'https://example.org/terms',
        privacyUrl: null,
        contactEmail: 'contact@example.test',
        limits: { maxUploadBytes: 10 * MB },
        // Turned on above (the bots below need them): the same switch as the routes' (0.0.31).
        // Off when unset is env.test's (@klang/shared).
        bots: true,
      },
    });
  });

  it('tells the panel what it is, bots included, in the /me it already asks for (0.0.32)', async () => {
    const me = await call('GET', '/api/v1/users/@me');
    const userId = BigInt(me.json<{ id: string }>().id);
    await db.insert(schema.staffMembers).values({ userId, role: 'moderator' });
    try {
      const response = await call('GET', '/api/admin/v1/me');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        instance: { edition: 'self', billing: false, discovery: false, bots: true },
      });
    } finally {
      await db.delete(schema.staffMembers).where(eq(schema.staffMembers.userId, userId));
    }
  });

  it('has no billing, Overture Pass, gift codes, panel business screens or Discovery: 404', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/billing'],
      ['POST', '/api/v1/billing/checkout'],
      ['POST', '/api/v1/billing/portal'],
      ['PUT', '/api/v1/billing/subscription'],
      ['PUT', '/api/v1/billing/boost'],
      ['POST', '/webhooks/stripe'],
      ['POST', '/webhooks/polar'],
      ['GET', '/api/v1/overture'],
      ['GET', '/api/v1/overture/me'],
      ['POST', '/api/v1/gift-codes/redeem'],
      ['GET', '/api/admin/v1/overture'],
      ['GET', '/api/admin/v1/subscriptions/1'],
      ['GET', '/api/admin/v1/grants'],
      ['GET', '/api/admin/v1/users/1/billing'],
      ['GET', '/api/v1/discovery'],
      ['PATCH', '/api/v1/guilds/1/discovery'],
      ['POST', '/api/admin/v1/guilds/1/discovery/hide'],
    ] as const) {
      const response = await call(method, url, method === 'GET' ? undefined : {});
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    // What isn't Cloud's stays: the panel's beta codes are registration by invite here.
    expect((await call('GET', '/api/admin/v1/beta-invites')).statusCode).toBe(403);
    expect((await call('GET', '/api/v1/users/@me')).statusCode).toBe(200);
  });

  it('gives everyone the top plans, with the limit the operator lowered', async () => {
    const mine = getEntitlements(null, 'free');
    expect(mine.maxUploadBytes).toBe(10 * MB);
    expect(mine.maxStorageBytes).toBe(100 * 1024 * MB);
    expect(mine.maxScreenShareQuality).toEqual({ width: 2560, height: 1440, fps: 60 });
    expect(mine.maxEmojis).toBe(100);
    expect(mine.animatedProfile).toBe(true);
    expect(mine.profileBadge).toBe(false);

    // Through the route: a server without a tier and an account without a plan.
    const created = await call('POST', '/api/v1/guilds', { name: 'Self' });
    expect(created.statusCode).toBe(201);
    const general =
      created
        .json<{ channels: { id: string; type: string }[] }>()
        .channels.find((channel) => channel.type === 'text')?.id ?? '';
    const upload = (sizeBytes: number) =>
      call('POST', `/api/v1/channels/${general}/attachments`, {
        filename: 'big.bin',
        contentType: 'application/octet-stream',
        sizeBytes,
      });
    // 30 MB: past the free plan's 25 in Cloud and past the 10 set here.
    const tooBig = await upload(30 * MB);
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toMatchObject({ details: { maxUploadBytes: 10 * MB } });
    expect((await upload(9 * MB)).statusCode).toBe(200);
    await call('DELETE', `/api/v1/guilds/${created.json<{ id: string }>().id}`);
  });

  it('lets any registered account create bots, without the beta nor Cloud’s developer terms', async () => {
    const status = await call('GET', '/api/v1/users/@me/developer');
    expect(status.json()).toMatchObject({ developer: true, termsAccepted: true });
    const created = await call('POST', '/api/v1/applications', { name: 'Self bot' });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ application: { id: string } }>().application.id;
    const deleted = await call('DELETE', `/api/v1/applications/${id}`, { name: 'Self bot' });
    expect(deleted.statusCode).toBe(204);
  });
});

describe('the image proxy and the bots’ CDN, without Cloudflare', () => {
  it('serves the paths bot libraries build, from the bucket, as the Worker does', async () => {
    // A default avatar: no storage needed.
    const avatar = await app.inject({ method: 'GET', url: '/api/media/embed/avatars/0.png' });
    expect(avatar.statusCode).toBe(200);
    expect(avatar.headers['content-type']).toBe('image/png');
    expect(avatar.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(avatar.headers['cache-control']).toContain('immutable');

    // An emoji in the bucket, by the path a library builds.
    const id = generate().toString();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2]);
    await putObject(`emojis/${id}`, png, 'image/png');
    try {
      const emoji = await app.inject({ method: 'GET', url: `/api/media/emojis/${id}.png` });
      expect(emoji.statusCode).toBe(200);
      expect(emoji.headers['content-type']).toBe('image/png');
      expect(new Uint8Array(emoji.rawPayload)).toEqual(png);
    } finally {
      await deleteObject(`emojis/${id}`);
    }
    // What isn't a library's path (attachments, pending uploads), never.
    for (const url of ['/api/media/attachments/1/a.png', '/api/media/pending/x', '/api/media/']) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
  });

  it('proxies only what the API signed, and never an address inside', async () => {
    const key = process.env['IMAGE_PROXY_KEY'] ?? '';
    const base = process.env['IMAGE_PROXY_URL'] ?? '';
    const path = (url: string) => new URL(url).pathname;
    // Signed for another image: 403.
    const sign = (url: string) => imageProxyAddress(base, imageProxySignature(key, url), url);
    const signed = sign('https://images.example.org/a.png');
    const forged = signed.replace(/\/[^/]+\/([^/]+)$/, '/AAAAAAAAAAAAAAAAAAAAAA/$1');
    expect((await app.inject({ method: 'GET', url: path(forged) })).statusCode).toBe(403);
    // Signed, but for the machine itself or the cloud metadata: nothing is asked.
    for (const target of ['https://127.0.0.1/a.png', 'https://169.254.169.254/latest/meta-data/']) {
      const inside = sign(target);
      const response = await app.inject({ method: 'GET', url: path(inside) });
      expect(response.statusCode, target).toBe(404);
    }
  });
});

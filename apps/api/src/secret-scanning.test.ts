import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { and, eq, schema } from '@klang/db';
import { DEVELOPER_TERMS_VERSION, type Application, type CreatedApplication } from '@klang/shared';
import { generateBotToken } from '@klang/shared/server-only';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { leakNotice } from './leaked-token-notice.js';
import { BUCKETS } from './rate-limit.js';
import {
  KeysUnavailableError,
  MAX_LEAKS_PER_REQUEST,
  SECRET_SCANNING_BODY_LIMIT,
  createGithubKeys,
  leakUrl,
  verifyGithubSignature,
  type LeakFeedback,
  type PublishedKey,
} from './secret-scanning.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * GitHub's secret scanning partner endpoint (Klang 0.0.26, U10; docs/12, 12.5). The signature
 * and the keys, pure, with a P-256 key pair made here; then `POST /api/secret-scanning/github`
 * in this process (`inject`), with the keys injected so nothing calls GitHub, against the real
 * database, Valkey and the running API and bot gateway of the `.env`: a leaked live token is
 * revoked (the bot gateway closes with `4004`, `/api/v10` answers 401), its owner is told once,
 * and everything else is a false positive.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const BOT_GATEWAY_PORT = process.env['BOT_GATEWAY_PORT'] ?? '3003';
const ROUTE = '/api/secret-scanning/github';
const TYPE = 'klang_bot_token';

interface Answer<T> {
  readonly status: number;
  readonly body: T;
}

function pemOf(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

function p256() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

function signed(body: string, privateKey: KeyObject): string {
  return sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'der' }).toString(
    'base64',
  );
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

describe('the signature', () => {
  const { privateKey, publicKey } = p256();
  const body = '[{"token":"x","type":"t","url":"","source":"content"}]';

  it('a good one over the exact bytes verifies; anything else doesn’t', () => {
    const signature = signed(body, privateKey);
    expect(verifyGithubSignature(Buffer.from(body), signature, publicKey)).toBe(true);
    // One byte more (a re-serialised body, a trailing newline).
    expect(verifyGithubSignature(Buffer.from(`${body}\n`), signature, publicKey)).toBe(false);
    // Another key.
    expect(verifyGithubSignature(Buffer.from(body), signature, p256().publicKey)).toBe(false);
    // Garbage, empty, not base64, too long, a DER that isn't a signature.
    for (const bad of ['', 'not base64!', 'A'.repeat(200), 'MAA=', signature.slice(4)]) {
      expect(verifyGithubSignature(Buffer.from(body), bad, publicKey)).toBe(false);
    }
  });
});

describe('GitHub’s keys', () => {
  const first = p256();
  const second = p256();

  it('loads them once, and again for an unknown id only after the wait', async () => {
    let now = 0;
    let loads = 0;
    let published: PublishedKey[] = [{ id: 'one', pem: pemOf(first.publicKey) }];
    const keys = createGithubKeys(
      () => {
        loads += 1;
        return Promise.resolve(published);
      },
      { retryAfterMs: 1000, refreshAfterMs: 60_000, now: () => now },
    );
    expect(await keys.keyFor('one')).not.toBeNull();
    expect(await keys.keyFor('one')).not.toBeNull();
    expect(loads).toBe(1);

    // GitHub rotates: the new id is fetched, but random ids can't make us ask in a loop.
    published = [...published, { id: 'two', pem: pemOf(second.publicKey) }];
    now = 500;
    expect(await keys.keyFor('two')).toBeNull();
    expect(loads).toBe(1);
    now = 1500;
    expect(await keys.keyFor('two')).not.toBeNull();
    expect(loads).toBe(2);
    expect(await keys.keyFor('nope')).toBeNull();
    expect(loads).toBe(2);

    // A day later, refreshed anyway.
    now = 70_000;
    await keys.keyFor('one');
    expect(loads).toBe(3);
  });

  it('only P-256 keys count', async () => {
    const keys = createGithubKeys(() =>
      Promise.resolve([
        {
          id: 'p384',
          pem: pemOf(generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey),
        },
        { id: 'ed', pem: pemOf(generateKeyPairSync('ed25519').publicKey) },
        { id: 'broken', pem: 'not a key' },
        { id: 'good', pem: pemOf(first.publicKey) },
      ]),
    );
    expect(await keys.keyFor('p384')).toBeNull();
    expect(await keys.keyFor('ed')).toBeNull();
    expect(await keys.keyFor('broken')).toBeNull();
    expect(await keys.keyFor('good')).not.toBeNull();
  });

  it('without any key, it can’t check (503); with some, a failed refresh keeps them', async () => {
    let fail = true;
    let now = 0;
    const keys = createGithubKeys(
      () =>
        fail
          ? Promise.reject(new Error('GitHub is down'))
          : Promise.resolve([{ id: 'one', pem: pemOf(first.publicKey) }]),
      { retryAfterMs: 10, refreshAfterMs: 100, now: () => now },
    );
    await expect(keys.keyFor('one')).rejects.toBeInstanceOf(KeysUnavailableError);
    fail = false;
    now = 20;
    expect(await keys.keyFor('one')).not.toBeNull();
    fail = true;
    now = 500;
    expect(await keys.keyFor('one')).not.toBeNull();
  });
});

describe('what the owner reads', () => {
  it('only an https URL is kept', () => {
    expect(leakUrl('https://github.com/a/b/blob/c/d.txt')).toBe(
      'https://github.com/a/b/blob/c/d.txt',
    );
    for (const bad of ['', null, undefined, 'javascript:alert(1)', 'http://x.test', 'nope']) {
      expect(leakUrl(bad)).toBeNull();
    }
    expect(leakUrl(`https://github.com/${'a'.repeat(3000)}`)).toBeNull();
  });

  it('in their language, with where it was found or GitHub', () => {
    expect(leakNotice('es', 'Pingo', 'https://github.com/x')).toContain('«Pingo»');
    expect(leakNotice('es', 'Pingo', 'https://github.com/x')).toContain('https://github.com/x');
    expect(leakNotice('en', 'Pingo', null)).toContain('(GitHub)');
  });
});

describe('POST /api/secret-scanning/github', () => {
  const pair = p256();
  const keyId = `test-${Math.random().toString(36).slice(2)}`;
  const ip = `198.51.100.${String(1 + Math.floor(Math.random() * 250))}`;
  let app: FastifyInstance;
  let loads = 0;

  async function notice(body: string, headers: Record<string, string> = {}) {
    return app.inject({
      method: 'POST',
      url: ROUTE,
      remoteAddress: ip,
      headers: {
        'content-type': 'application/json',
        'github-public-key-identifier': keyId,
        'github-public-key-signature': signed(body, pair.privateKey),
        ...headers,
      },
      payload: body,
    });
  }

  function leaks(tokens: readonly string[], url = 'https://github.com/octo/repo/blob/1/bot.js') {
    return JSON.stringify(tokens.map((token) => ({ token, type: TYPE, url, source: 'content' })));
  }

  beforeAll(async () => {
    app = buildServer({
      logLevel: 'silent',
      secretScanningKeys: createGithubKeys(() => {
        loads += 1;
        return Promise.resolve([{ id: keyId, pem: pemOf(pair.publicKey) }]);
      }),
    });
    await app.ready();
  }, 30_000);

  beforeEach(async () => {
    await valkey.del(`rl:${BUCKETS.secretScanning.name}:${ip}`);
  });

  afterAll(async () => {
    await valkey.del(`rl:${BUCKETS.secretScanning.name}:${ip}`);
    await app.close();
    await sql.end();
    valkey.disconnect();
  });

  it('without a signature, with an unknown key or a wrong one: 401, and nothing is read', async () => {
    const body = leaks(['whatever']);
    const unsigned = await app.inject({
      method: 'POST',
      url: ROUTE,
      remoteAddress: ip,
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(unsigned.statusCode).toBe(401);
    expect(unsigned.json()).toMatchObject({ code: 3000 });

    const unknownKey = await notice(body, { 'github-public-key-identifier': 'someone-else' });
    expect(unknownKey.statusCode).toBe(401);

    const otherKey = await notice(body, {
      'github-public-key-signature': signed(body, p256().privateKey),
    });
    expect(otherKey.statusCode).toBe(401);

    // Signed, then changed on the way.
    const tampered = await app.inject({
      method: 'POST',
      url: ROUTE,
      remoteAddress: ip,
      headers: {
        'content-type': 'application/json',
        'github-public-key-identifier': keyId,
        'github-public-key-signature': signed(body, pair.privateKey),
      },
      payload: body.replace('whatever', 'whatevex'),
    });
    expect(tampered.statusCode).toBe(401);
    // The key was loaded once, not once per unknown id (the wait between fetches).
    expect(loads).toBe(1);
  });

  it('no CORS, not even for the web’s origin, and no session needed', async () => {
    const response = await notice('[]', { origin: WEB.origin });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('garbage, the wrong shape, too many tokens or too big a body: rejected', async () => {
    expect((await notice('not json')).statusCode).toBe(400);
    expect((await notice('{"token":"x"}')).statusCode).toBe(400);
    expect((await notice('[{"token":1,"type":"t"}]')).statusCode).toBe(400);
    const many = JSON.stringify(
      Array.from({ length: MAX_LEAKS_PER_REQUEST + 1 }, () => ({ token: 'x', type: TYPE })),
    );
    expect((await notice(many)).statusCode).toBe(400);
    const huge = JSON.stringify([
      { token: 'x', type: TYPE, url: 'a'.repeat(SECRET_SCANNING_BODY_LIMIT) },
    ]);
    expect((await notice(huge)).statusCode).toBe(413);
    const wrongType = await app.inject({
      method: 'POST',
      url: ROUTE,
      remoteAddress: ip,
      headers: { 'content-type': 'text/plain', 'github-public-key-identifier': keyId },
      payload: '[]',
    });
    expect(wrongType.statusCode).toBe(415);
  });

  it('tokens that aren’t live are false positives, by their SHA-256', async () => {
    const nobodys = generateBotToken(1571312574943444992n);
    const badCrc = `${nobodys.slice(0, -1)}${nobodys.endsWith('0') ? '1' : '0'}`;
    const tokens = [nobodys, badCrc, 'ghp_notours'];
    const response = await notice(leaks(tokens));
    expect(response.statusCode).toBe(200);
    expect(response.json<LeakFeedback[]>()).toEqual(
      tokens.map((token) => ({
        token_hash: sha256(token),
        token_type: TYPE,
        label: 'false_positive',
      })),
    );
    // Never the token itself in the answer.
    expect(response.body).not.toContain(nobodys);
  });

  it('past the limit per IP, 429 before anything is verified', async () => {
    await valkey.hset(`rl:${BUCKETS.secretScanning.name}:${ip}`, {
      tokens: '0',
      updated: String(Date.now()),
    });
    expect((await notice('[]')).statusCode).toBe(429);
  });

  describe('a live token', () => {
    let cookie: string;
    let ownerId: string;
    let application: CreatedApplication;

    async function api<T>(method: string, path: string, body?: unknown): Promise<Answer<T>> {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: {
          ...WEB,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
    }

    beforeAll(async () => {
      const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
        method: 'POST',
        headers: { ...WEB, 'content-type': 'application/json' },
        body: '{}',
      });
      cookie = signUp.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const claimed = await api<unknown>('POST', '/api/v1/users/@me/claim', {
        username: `s${suffix}`,
        displayName: 'Leak tester',
        email: `s${suffix}@example.com`,
        password: 'a-long-enough-password',
      });
      expect(claimed.status).toBeLessThan(300);
      ownerId = (await api<{ id: string }>('GET', '/api/v1/users/@me')).body.id;
      await db
        .insert(schema.botDevelopers)
        .values({ userId: BigInt(ownerId) })
        .onConflictDoNothing();
      const created = await api<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Leaky',
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(created.status).toBe(201);
      application = created.body;
    }, 30_000);

    afterAll(async () => {
      await valkey.del(`bot-token:leaked:${sha256(application.token)}`);
    });

    async function warnings() {
      return db
        .select()
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, BigInt(ownerId)),
            eq(schema.notifications.type, 'warning'),
          ),
        )
        .limit(10);
    }

    /** The bot, connected to the running bot gateway and past `READY`. */
    async function connectBot(): Promise<{ closed: Promise<number> }> {
      const socket = new WebSocket(`ws://localhost:${BOT_GATEWAY_PORT}/?v=10&encoding=json`);
      const frames: { op: number; t?: string | null }[] = [];
      socket.addEventListener('message', (event) => {
        frames.push(JSON.parse(String((event as { data: unknown }).data)) as (typeof frames)[0]);
      });
      const closed = new Promise<number>((resolve) => {
        socket.addEventListener('close', (event) => {
          resolve((event as { code: number }).code);
        });
      });
      const waitFor = async (match: (frame: (typeof frames)[0]) => boolean, label: string) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (frames.some(match)) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`${label} did not arrive`);
      };
      await waitFor((frame) => frame.op === 10, 'HELLO');
      socket.send(
        JSON.stringify({
          op: 2,
          d: {
            token: application.token,
            intents: 1,
            properties: { os: 'linux', browser: 'test', device: 'test' },
          },
        }),
      );
      await waitFor((frame) => frame.t === 'READY', 'READY');
      return { closed };
    }

    it('is revoked at once: the bot is disconnected, the REST refuses it, the owner is told', async () => {
      const me = await fetch(`${API}/api/v10/users/@me`, {
        headers: { authorization: `Bot ${application.token}` },
      });
      expect(me.status).toBe(200);
      const bot = await connectBot();

      const url = 'https://github.com/octo/repo/blob/1/bot.js';
      // The same token twice in one notice, and one that isn't ours.
      const response = await notice(leaks([application.token, application.token, 'nope'], url));
      expect(response.statusCode).toBe(200);
      const hash = sha256(application.token);
      expect(response.json<LeakFeedback[]>()).toEqual([
        { token_hash: hash, token_type: TYPE, label: 'true_positive' },
        { token_hash: hash, token_type: TYPE, label: 'true_positive' },
        { token_hash: sha256('nope'), token_type: TYPE, label: 'false_positive' },
      ]);

      expect(await Promise.race([bot.closed, new Promise((r) => setTimeout(r, 5000, -1))])).toBe(
        4004,
      );
      const after = await fetch(`${API}/api/v10/users/@me`, {
        headers: { authorization: `Bot ${application.token}` },
      });
      expect(after.status).toBe(401);

      // No new token: the portal says it has none and offers to reset it.
      const portal = await api<Application>(
        'GET',
        `/api/v1/applications/${application.application.id}`,
      );
      expect(portal.status).toBe(200);
      expect(portal.body.token).toBeNull();

      const [notification, ...more] = await warnings();
      expect(more).toHaveLength(0);
      expect(notification?.actorId).toBeNull();
      expect(notification?.sanctionId).toBeNull();
      expect(notification?.data).toMatchObject({
        leakedToken: { applicationId: application.application.id, application: 'Leaky', url },
      });
      expect(String(notification?.data?.['reason'])).toContain(url);
      // It waits up to 5 s for HELLO and 5 s for READY from the running bot gateway (the CI starts
      // it next to the API): more than Vitest's default 5 s, so a slow start fails with a clear
      // "did not arrive" instead of a timeout.
    }, 15_000);

    it('the same notice again: still a true positive, and nobody is told twice', async () => {
      const response = await notice(leaks([application.token]));
      expect(response.statusCode).toBe(200);
      expect(response.json<LeakFeedback[]>()[0]?.label).toBe('true_positive');
      expect(await warnings()).toHaveLength(1);
    });

    it('resetting gives a working token, and a late notice of the old one doesn’t touch it', async () => {
      const reset = await api<CreatedApplication>(
        'POST',
        `/api/v1/applications/${application.application.id}/bot/reset-token`,
        { password: 'a-long-enough-password' },
      );
      expect(reset.status).toBe(200);
      const fresh = reset.body.token;
      expect(fresh).not.toBe(application.token);

      const response = await notice(leaks([application.token]));
      expect(response.json<LeakFeedback[]>()[0]?.label).toBe('true_positive');
      expect(await warnings()).toHaveLength(1);
      const me = await fetch(`${API}/api/v10/users/@me`, {
        headers: { authorization: `Bot ${fresh}` },
      });
      expect(me.status).toBe(200);
    });
  });
});

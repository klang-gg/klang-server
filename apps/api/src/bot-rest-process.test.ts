import { generateBotToken } from '@klang/shared/server-only';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BOT_BUCKETS, bucketState, forgetBlockedIps } from './bot-rest/limits.js';
import { sql } from './db.js';
import { buildServer } from './server.js';
import { valkey } from './valkey.js';

/**
 * `/api/v10` inside this process (`inject`): what can't be seen from outside the API. That the
 * token never reaches the request log, that an IP past Discord's invalid request limit is turned
 * away, that these paths get no CORS, and how a bucket is told in the headers (pure).
 */
const lines: string[] = [];
let app: FastifyInstance;
const ip = `203.0.113.${String(1 + Math.floor(Math.random() * 250))}`;

beforeAll(async () => {
  app = buildServer({ logLevel: 'trace', logStream: { write: (line) => lines.push(line) } });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await valkey.del(`rl:${BOT_BUCKETS.invalid.name}:${ip}`, `rl:${BOT_BUCKETS.globalIp.name}:${ip}`);
  forgetBlockedIps();
  await app.close();
  await sql.end();
  valkey.disconnect();
});

describe('/api/v10 in the process', () => {
  it('the token never reaches the log, whatever the answer', async () => {
    const token = generateBotToken(1571312574943444992n);
    for (const url of ['/api/v10/users/@me', '/api/v9/channels/1/messages', '/api/v10/nope']) {
      await app.inject({
        method: 'GET',
        url,
        remoteAddress: ip,
        headers: { authorization: `Bot ${token}` },
      });
    }
    const log = lines.join('');
    expect(log).toContain('/api/v10/users/@me');
    expect(log).not.toContain(token);
    expect(log).not.toContain(token.split('.')[2] ?? '');
  });

  it('no CORS on /api/v10, not even for the web’s origin', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v10/gateway',
      remoteAddress: ip,
      headers: { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('past 10 000 invalid requests in 10 minutes, the IP is turned away', async () => {
    // The bucket nearly empty, as after 10 000 401s.
    await valkey.hset(`rl:${BOT_BUCKETS.invalid.name}:${ip}`, {
      tokens: '0',
      updated: String(Date.now()),
    });
    const unauthorized = await app.inject({
      method: 'GET',
      url: '/api/v10/users/@me',
      remoteAddress: ip,
    });
    expect(unauthorized.statusCode).toBe(401);
    // The count goes after answering.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const blocked = await app.inject({ method: 'GET', url: '/api/v10/gateway', remoteAddress: ip });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ global: true });
    expect(blocked.headers['x-ratelimit-global']).toBe('true');
    // Another IP isn't touched.
    const other = await app.inject({
      method: 'GET',
      url: '/api/v10/gateway',
      remoteAddress: '198.51.100.7',
    });
    expect(other.statusCode).toBe(200);
  });

  it('a bucket is told as Discord’s: when it’s empty, until the next token; otherwise, until it’s full', () => {
    const bucket = { name: 'test', capacity: 5, windowSeconds: 5 };
    expect(bucketState(bucket, true, 4)).toEqual({
      allowed: true,
      remaining: 4,
      resetAfterMs: 1000,
    });
    expect(bucketState(bucket, true, 0.5)).toEqual({
      allowed: true,
      remaining: 0,
      resetAfterMs: 500,
    });
    expect(bucketState(bucket, false, 0.25)).toEqual({
      allowed: false,
      remaining: 0,
      resetAfterMs: 750,
    });
    expect(bucketState({ name: 'g', capacity: 50, windowSeconds: 1 }, true, 49).resetAfterMs).toBe(
      20,
    );
  });
});

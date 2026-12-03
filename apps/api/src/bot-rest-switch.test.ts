import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * `BOTS_ENABLED=false` (docs/12, 12.5, the closed beta): the general switch. The environment is
 * read on import, so it's set before loading anything (hence the `import()`s, as beta.test).
 * Off, every route of `/api/v10` is a 401, `GET /gateway` included, and nothing else changes.
 */
process.env['BOTS_ENABLED'] = 'false';

const { buildServer } = await import('./server.js');
const { sql } = await import('./db.js');
const { valkey } = await import('./valkey.js');
const { generateBotToken } = await import('@klang/shared/server-only');

let app: FastifyInstance;

beforeAll(async () => {
  app = buildServer();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await sql.end();
  valkey.disconnect();
});

describe('BOTS_ENABLED off', () => {
  it('every route answers 401, even where to connect', async () => {
    const token = generateBotToken(1571312574943444992n);
    for (const url of ['/api/v10/gateway', '/api/v10/gateway/bot', '/api/v9/users/@me']) {
      const response = await app.inject({
        method: 'GET',
        url,
        remoteAddress: '198.51.100.20',
        headers: { authorization: `Bot ${token}` },
      });
      expect(response.statusCode, url).toBe(401);
      expect(response.json()).toEqual({ code: 0, message: '401: Unauthorized' });
    }
  });

  it('a route that doesn’t exist is still a 404, and /api/v1 is untouched', async () => {
    const missing = await app.inject({ method: 'GET', url: '/api/v10/nope' });
    expect(missing.statusCode).toBe(404);
    const beta = await app.inject({ method: 'GET', url: '/api/v1/beta' });
    expect(beta.statusCode).toBe(200);
  });
});

import { BETA_HEADER, BETA_ERRORS, formatBetaCode } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The closed beta against the real API (`inject`) and Postgres. The environment is read on
 * import, so the beta is closed before loading anything: hence the `import()`s.
 *
 * Needs the infrastructure up (Postgres and Valkey).
 */
process.env['BETA_CLOSED'] = 'true';

const { buildServer } = await import('./server.js');
const { createBetaCodes, revokeBetaCode } = await import('./beta.js');
const { env } = await import('./env.js');
const { sql } = await import('./db.js');
const { valkey } = await import('./valkey.js');

let app: FastifyInstance;
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.7`;

function signIn(code?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/anonymous',
    remoteAddress: ip,
    headers: {
      origin: env.WEB_ORIGIN,
      'content-type': 'application/json',
      ...(code === undefined ? {} : { [BETA_HEADER]: code }),
    },
    payload: '{}',
  });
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

describe('closed beta', () => {
  it('the web knows it is closed without having a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/beta', remoteAddress: ip });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ closed: true });
  });

  it('without a code no account is created', async () => {
    const response = await signIn();
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string }>().code).toBe(BETA_ERRORS.missing);
  });

  it('a code works as many times as it has uses, however it is written', async () => {
    const [code] = await createBetaCodes({ count: 1, maxUses: 2, validDays: 7 }, null);
    const text = formatBetaCode(code?.code ?? '').toLowerCase();

    expect((await signIn(text)).statusCode).toBe(200);
    expect((await signIn(text)).statusCode).toBe(200);
    const third = await signIn(text);
    expect(third.statusCode).toBe(403);
    expect(third.json<{ code: string }>().code).toBe(BETA_ERRORS.invalid);
  });

  it('two sign-ups at once with the last use: only one gets in', async () => {
    const [code] = await createBetaCodes({ count: 1, maxUses: 1, validDays: null }, null);
    const results = await Promise.all([signIn(code?.code), signIn(code?.code)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
  });

  it('a revoked code stops working', async () => {
    const [code] = await createBetaCodes({ count: 1, maxUses: 5, validDays: null }, null);
    await revokeBetaCode({ code: code?.code ?? '' });
    expect((await signIn(code?.code)).statusCode).toBe(403);
  });

  it('creates N distinct codes at once', async () => {
    const codes = await createBetaCodes({ count: 20, maxUses: 1, validDays: 30 }, null);
    expect(new Set(codes.map((c) => c.code)).size).toBe(20);
    expect(codes.every((c) => /^[2-9A-HJKMNP-Z]{10}$/.test(c.code))).toBe(true);
  });
});

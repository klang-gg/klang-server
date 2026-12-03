import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The API's IP behind Cloudflare and the hosting platform's proxy (docs/09, client IP), with
 * injected requests: the socket address is the proxy's, which appends to `X-Forwarded-For`
 * whoever talked to it. The same one-hop trust as server.ts.
 *
 * With `BEHIND_CLOUDFLARE` on, which is off in the development `.env`: it is set
 * before loading the environment.
 */
const PLATFORM_PROXY = '100.64.0.2';
const CLOUDFLARE = '172.64.0.1';
const OTHER = '198.51.100.7';
const CLIENT = '203.0.113.9';

let app: FastifyInstance;

beforeAll(async () => {
  vi.stubEnv('BEHIND_CLOUDFLARE', 'true');
  vi.stubEnv('TRUST_PROXY_HOPS', '1');
  vi.resetModules();
  const { clientIp } = await import('./ip.js');
  const { REAL_IP_HEADER: realIpHeader, toWebHeaders } = await import('./http.js');

  app = Fastify({ trustProxy: (_address: string, hop: number) => hop < 1 });
  app.get('/ip', (request) => ({
    ip: clientIp(request),
    fromBetterAuth: toWebHeaders(request).get(realIpHeader),
  }));
  await app.ready();
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

async function ipOf(
  headers: Record<string, string>,
): Promise<{ ip: string; fromBetterAuth: string }> {
  const response = await app.inject({
    method: 'GET',
    url: '/ip',
    remoteAddress: PLATFORM_PROXY,
    headers,
  });
  return response.json();
}

describe('the IP of whoever calls the API', () => {
  it("from Cloudflare and with CF-Connecting-IP, the client's", async () => {
    const { ip } = await ipOf({ 'x-forwarded-for': CLOUDFLARE, 'cf-connecting-ip': CLIENT });
    expect(ip).toBe(CLIENT);
  });

  it("from Cloudflare without the header, Cloudflare's", async () => {
    expect((await ipOf({ 'x-forwarded-for': CLOUDFLARE })).ip).toBe(CLOUDFLARE);
  });

  it("from another IP, CF-Connecting-IP doesn't count", async () => {
    const { ip } = await ipOf({ 'x-forwarded-for': OTHER, 'cf-connecting-ip': CLIENT });
    expect(ip).toBe(OTHER);
  });

  it("without any header, the socket's", async () => {
    expect((await ipOf({})).ip).toBe(PLATFORM_PROXY);
  });

  it('a made-up X-Forwarded-For does not sneak in a Cloudflare IP', async () => {
    const { ip } = await ipOf({
      'x-forwarded-for': `${CLOUDFLARE}, ${OTHER}`,
      'cf-connecting-ip': CLIENT,
    });
    expect(ip).toBe(OTHER);
  });

  it('Better Auth gets the same one, even if the client sends its own', async () => {
    const { fromBetterAuth } = await ipOf({
      'x-forwarded-for': CLOUDFLARE,
      'cf-connecting-ip': CLIENT,
      'x-klang-real-ip': '6.6.6.6',
    });
    expect(fromBetterAuth).toBe(CLIENT);
  });
});

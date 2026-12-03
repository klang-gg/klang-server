import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { freePorts } from './testing/ports.js';

/**
 * The gateway behind Cloudflare and the hosting platform's proxy (docs/09), against a real
 * instance:
 * the per-IP connection limit counts the client's IP (`CF-Connecting-IP`) only if
 * whoever talked to the proxy is Cloudflare; and `/metrics` is not on the public port,
 * but on its own.
 *
 * With two connections per IP, like the "narrow" instance in rate-limits.test.ts. The
 * platform's proxy is simulated with `X-Forwarded-For`: what it adds is the last entry.
 */
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const [PORT = 0, METRICS_PORT = 0] = await freePorts(2);
/** Inside 104.16.0.0/13 and 2606:4700::/32. */
const CLOUDFLARE = '104.16.1.1';
const CLOUDFLARE_V6 = '2606:4700::6810:1';

let gateway: ChildProcess | undefined;

beforeAll(async () => {
  gateway = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(PORT),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(PORT)}`,
      GATEWAY_METRICS_PORT: String(METRICS_PORT),
      GATEWAY_METRICS_HOST: '127.0.0.1',
      GATEWAY_CONNECTIONS_PER_5_MIN: '2',
      TRUST_PROXY_HOPS: '1',
      BEHIND_CLOUDFLARE: 'true',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      if ((await fetch(`http://localhost:${String(PORT)}/health`)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The gateway did not start.');
}, 20_000);

afterAll(() => {
  gateway?.kill('SIGKILL');
});

/** A hand-made `upgrade` with whatever headers are wanted. Returns the status. */
function requestSocket(headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: 'localhost',
      port: PORT,
      path: '/?v=1&encoding=json',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('dieciseis-bytes!').toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** A different documentation IP on every run: the bucket lives in Valkey. */
function newIp(): string {
  return `203.0.${String(Math.floor(Math.random() * 250))}.${String(1 + Math.floor(Math.random() * 250))}`;
}

describe('the gateway behind Cloudflare', () => {
  it('from Cloudflare, each client (CF-Connecting-IP) has its own bucket', async () => {
    const a = newIp();
    const b = `${a.slice(0, a.lastIndexOf('.'))}.251`;
    const from = (client: string): Record<string, string> => ({
      'x-forwarded-for': `${client}, ${CLOUDFLARE}`,
      'cf-connecting-ip': client,
    });
    expect(await requestSocket(from(a))).toBe(101);
    expect(await requestSocket(from(a))).toBe(101);
    expect(await requestSocket(from(a))).toBe(429);
    // Another client behind the same Cloudflare IP doesn't pay for the first one.
    expect(await requestSocket(from(b))).toBe(101);
  }, 20_000);

  it('over IPv6 too', async () => {
    const client = newIp();
    const headers = { 'x-forwarded-for': CLOUDFLARE_V6, 'cf-connecting-ip': client };
    expect(await requestSocket(headers)).toBe(101);
    expect(await requestSocket(headers)).toBe(101);
    expect(await requestSocket(headers)).toBe(429);
  }, 20_000);

  it('from another IP, changing CF-Connecting-IP on every attempt does nothing', async () => {
    const attacker = newIp();
    const attempt = (): Promise<number> =>
      requestSocket({ 'x-forwarded-for': attacker, 'cf-connecting-ip': newIp() });
    expect(await attempt()).toBe(101);
    expect(await attempt()).toBe(101);
    expect(await attempt()).toBe(429);
  }, 20_000);

  it('from Cloudflare without the header, the Cloudflare IP counts', async () => {
    // A new Cloudflare IP on every run (inside 162.158.0.0/15).
    const fromCloudflare = `162.158.${String(Math.floor(Math.random() * 250))}.${String(1 + Math.floor(Math.random() * 250))}`;
    const headers = { 'x-forwarded-for': fromCloudflare };
    expect(await requestSocket(headers)).toBe(101);
    expect(await requestSocket(headers)).toBe(101);
    expect(await requestSocket(headers)).toBe(429);
  }, 20_000);
});

describe('/metrics', () => {
  it('is not on the public port', async () => {
    const response = await fetch(`http://localhost:${String(PORT)}/metrics`).catch(() => null);
    // uWS answers nothing that isn't /health or an upgrade: either an error or no metrics.
    const text = response ? await response.text() : '';
    expect(text).not.toContain('# TYPE');
  });

  it('is on its own', async () => {
    const response = await fetch(`http://127.0.0.1:${String(METRICS_PORT)}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('# TYPE');
  });
});

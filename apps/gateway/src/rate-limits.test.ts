import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';

import { CloseCode, GATEWAY_RATE_LIMITS, Opcode } from '@klang/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { freePorts } from './testing/ports.js';

/**
 * The gateway's limits (docs/03, limits), against a real instance.
 *
 * One with two connections per IP, to see the door close; and a roomy one, for the
 * frame budget and to open many connections in a row without hitting the limit (the
 * bucket is per IP and lives in Valkey: all the tests and the development gateway share
 * it). It doesn't need the API: none of this gets to identify.
 */
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const [NARROW_PORT = 0, NORMAL_PORT = 0] = await freePorts(2);

function start(port: number, extra: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      GATEWAY_PORT: String(port),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(port)}`,
      LOG_LEVEL: 'warn',
      ...extra,
    },
    // The gateway's errors, in sight: if a test sees an odd close, what the process says
    // is the only thing that explains it (in CI there is no other way to see it).
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.on('exit', (code, signal) => {
    if (signal !== 'SIGKILL') console.error(`[gateway ${String(port)}] exited (${String(code)})`);
  });
  return (async () => {
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        if ((await fetch(`http://localhost:${String(port)}/health`)).ok) return child;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`The gateway on port ${String(port)} did not start.`);
  })();
}

/** A hand-made `upgrade`, to be able to send `X-Forwarded-For`. Returns the status. */
function requestSocket(port: number, ip: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: 'localhost',
      port,
      path: '/?v=1&encoding=json',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.from('dieciseis-bytes!').toString('base64'),
        'x-forwarded-for': `6.6.6.6, ${ip}`,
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

let narrow: ChildProcess | undefined;
let normal: ChildProcess | undefined;

beforeAll(async () => {
  [narrow, normal] = await Promise.all([
    start(NARROW_PORT, { GATEWAY_CONNECTIONS_PER_5_MIN: '2', TRUST_PROXY_HOPS: '1' }),
    start(NORMAL_PORT, { GATEWAY_CONNECTIONS_PER_5_MIN: '100000' }),
  ]);
}, 20_000);

afterAll(() => {
  narrow?.kill('SIGKILL');
  normal?.kill('SIGKILL');
});

describe('gateway limits', () => {
  it('the third connection from an IP within 5 minutes stays at the door', async () => {
    // A new IP on every run: the bucket lives in Valkey and outlives the test.
    const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.1`;
    expect(await requestSocket(NARROW_PORT, ip)).toBe(101);
    expect(await requestSocket(NARROW_PORT, ip)).toBe(101);
    expect(await requestSocket(NARROW_PORT, ip)).toBe(429);
    // Another IP doesn't pay for the first one.
    expect(await requestSocket(NARROW_PORT, `${ip}0`)).toBe(101);
  }, 20_000);

  it('whoever sends too many frames leaves with 4008', async () => {
    const socket = new WebSocket(`ws://localhost:${String(NORMAL_PORT)}/?v=1&encoding=json`);
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener('close', (event) => {
        resolve((event as { code: number }).code);
      });
    });
    await new Promise((resolve) => {
      socket.addEventListener('open', resolve);
    });

    const heartbeat = JSON.stringify({ op: Opcode.HEARTBEAT, d: null });
    for (let i = 0; i <= GATEWAY_RATE_LIMITS.frames.capacity; i++) socket.send(heartbeat);

    expect(await closed).toBe(CloseCode.RATE_LIMITED);
  }, 20_000);

  it('a normal client gets nowhere near the limit', async () => {
    const socket = new WebSocket(`ws://localhost:${String(NORMAL_PORT)}/?v=1&encoding=json`);
    let code: number | null = null;
    socket.addEventListener('close', (event) => {
      code = (event as { code: number }).code;
    });
    await new Promise((resolve) => {
      socket.addEventListener('open', resolve);
    });

    // Ten heartbeats in a row: far more than a client does in a minute.
    for (let i = 0; i < 10; i++) socket.send(JSON.stringify({ op: Opcode.HEARTBEAT, d: null }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(normal?.exitCode, 'the gateway has crashed').toBeNull();
    expect(code).toBeNull();
    socket.close();
  }, 20_000);

  it('no connection drops right after opening', async () => {
    // Since the `upgrade` waits for Valkey, the socket is opened outside the uWS handler.
    // With uWebSockets.js before 20.69 that closed some connections right after the
    // HELLO, with no code (1006): on Linux, one in every thirty or forty. In CI it showed
    // up as a READY that never arrived or an unredeemed ticket. A single connection
    // almost never hits it; a hundred and fifty in a row, almost always.
    for (let i = 1; i <= 150; i++) {
      const socket = new WebSocket(`ws://localhost:${String(NORMAL_PORT)}/?v=1&encoding=json`);
      // Alive means it answers a heartbeat sent after the HELLO: a round trip.
      const result = await new Promise<string>((resolve) => {
        socket.addEventListener('message', (event) => {
          const { op } = JSON.parse(String((event as { data: unknown }).data)) as { op: number };
          if (op === Opcode.HELLO) socket.send(JSON.stringify({ op: Opcode.HEARTBEAT, d: null }));
          if (op === Opcode.HEARTBEAT_ACK) resolve('alive');
        });
        socket.addEventListener('close', (event) => {
          resolve(`closed with ${String((event as { code: number }).code)}`);
        });
      });
      socket.close();
      expect(result, `connection ${String(i)}`).toBe('alive');
    }
  }, 30_000);
});

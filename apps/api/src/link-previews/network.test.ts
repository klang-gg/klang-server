/**
 * The protection of previews against SSRF (docs/09, link previews).
 *
 * What must never happen: that a URL written in a message makes the server request something
 * from its own machine, from the internal network or from the cloud metadata, neither
 * directly, nor through a redirect, nor by changing what DNS answers between the check and
 * the connection.
 *
 * The test servers listen on 127.0.0.1, which can only be requested with `allowLocal`
 * (what the e2e uses). Without it, not even that.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isLoopback, ipRejectionReason } from './addresses.js';
import {
  FetchFailure,
  USER_AGENT,
  checkUrl,
  safeAddress,
  safeFetch,
  safeFetchOnce,
  safePost,
  type FetchOptions,
  type Resolver,
} from './network.js';

describe('ipRejectionReason', () => {
  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // AWS, GCP and Azure metadata
    '100.64.0.1', // CGNAT
    '100.100.100.200', // Alibaba metadata
    '192.0.0.192', // Oracle metadata
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1', // IPv4-mapped, in both forms
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::127.0.0.1', // IPv4-compatible (deprecated)
    'fc00::1', // ULA
    'fd00:ec2::254', // AWS metadata over IPv6
    'fe80::1', // link-local
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '64:ff9b::7f00:1', // NAT64 with 127.0.0.1 inside
    '2001:db8::1',
    '2001::1', // Teredo
    '2002:7f00:1::1', // 6to4 with 127.0.0.1 inside
  ])('blocks %s', (ip) => {
    expect(ipRejectionReason(ip)).not.toBeNull();
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.215.14', '172.32.0.1', '2606:4700:4700::1111'])(
    'allows %s, which is on the Internet',
    (ip) => {
      expect(ipRejectionReason(ip)).toBeNull();
    },
  );

  it('a public IPv4 mapped in IPv6 is worth what the IPv4 is', () => {
    expect(ipRejectionReason('::ffff:8.8.8.8')).toBeNull();
  });

  it('what is not an IP is rejected', () => {
    expect(ipRejectionReason('localhost')).not.toBeNull();
    expect(ipRejectionReason('1.2.3')).not.toBeNull();
  });

  it('esLoopback only recognises the machine itself', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('127.8.9.10')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('10.0.0.1')).toBe(false);
    expect(isLoopback('169.254.169.254')).toBe(false);
  });
});

describe('checkUrl', () => {
  const rejects = (url: string, allowLocal = false): void => {
    expect(() => checkUrl(url, allowLocal)).toThrow(FetchFailure);
  };

  it('only http and https', () => {
    rejects('file:///etc/passwd');
    rejects('ftp://ejemplo.com/');
    rejects('gopher://ejemplo.com:70/');
    rejects('javascript:alert(1)');
    expect(checkUrl('https://ejemplo.com/a').hostname).toBe('ejemplo.com');
    expect(checkUrl('http://ejemplo.com/a').hostname).toBe('ejemplo.com');
  });

  it('only ports 80 and 443', () => {
    rejects('http://ejemplo.com:8080/');
    rejects('https://ejemplo.com:6379/');
    rejects('http://ejemplo.com:22/');
    expect(checkUrl('http://ejemplo.com:80/').port).toBe('');
    expect(checkUrl('https://ejemplo.com:443/').port).toBe('');
  });

  it('no credentials and no names without a domain', () => {
    rejects('https://usuario:clave@ejemplo.com/');
    rejects('http://intranet/');
    rejects('http://localhost/');
  });

  it('with permitirLocal, the port is checked when resolving (below)', () => {
    expect(checkUrl('http://127.0.0.1:3007/', true).port).toBe('3007');
    expect(checkUrl('http://localhost:3007/', true).port).toBe('3007');
    expect(checkUrl('http://[::1]:3007/', true).port).toBe('3007');
    rejects('http://intranet:3007/', true);
  });
});

describe('safeAddress', () => {
  const resolverWith =
    (addresses: readonly string[]): Resolver =>
    () =>
      Promise.resolve(
        addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
      );

  it('rejects a name that points to the internal network', async () => {
    for (const ip of ['127.0.0.1', '10.0.0.8', '169.254.169.254', '::1', '::ffff:192.168.0.1']) {
      await expect(
        safeAddress(new URL('https://interno.ejemplo.com/'), false, resolverWith([ip])),
      ).rejects.toThrow(FetchFailure);
    }
  });

  it('rejects a name with one public and one private address', async () => {
    await expect(
      safeAddress(
        new URL('https://mezcla.ejemplo.com/'),
        false,
        resolverWith(['93.184.215.14', '127.0.0.1']),
      ),
    ).rejects.toThrow(/closed address/);
  });

  it('rejects a private IP written as is, without asking DNS', async () => {
    let asked = false;
    const resolver: Resolver = () => {
      asked = true;
      return Promise.resolve([]);
    };
    await expect(
      safeAddress(new URL('http://169.254.169.254/latest/meta-data/'), false, resolver),
    ).rejects.toThrow(FetchFailure);
    await expect(safeAddress(new URL('http://[::1]/'), false, resolver)).rejects.toThrow(
      FetchFailure,
    );
    expect(asked).toBe(false);
  });

  it('returns the checked address, which is the one it connects to', async () => {
    await expect(
      safeAddress(new URL('https://ejemplo.com/'), false, resolverWith(['93.184.215.14'])),
    ).resolves.toEqual({ address: '93.184.215.14', family: 4 });
  });

  it('with permitirLocal, another port only if it is the machine itself', async () => {
    await expect(
      safeAddress(new URL('http://ejemplo.com:3007/'), true, resolverWith(['127.0.0.1'])),
    ).resolves.toEqual({ address: '127.0.0.1', family: 4 });
    await expect(
      safeAddress(new URL('http://ejemplo.com:3007/'), true, resolverWith(['93.184.215.14'])),
    ).rejects.toThrow(/port/);
    await expect(
      safeAddress(new URL('http://10.0.0.1:3007/'), true, resolverWith([])),
    ).rejects.toThrow(/port/);
    // And the rest of the internal network stays closed.
    await expect(
      safeAddress(new URL('http://ejemplo.com/'), true, resolverWith(['192.168.1.1'])),
    ).rejects.toThrow(/closed address/);
  });
});

// --- Against real servers on the machine itself ---

interface Received {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
}

let server: Server;
let base: string;
let port: number;
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    received.push({ path, headers: req.headers });

    if (path === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Hola</title></head><body>cuerpo</body></html>');
    } else if (path === '/to-metadata') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    } else if (path === '/to-other-network') {
      res.writeHead(301, { location: 'http://10.0.0.1/' });
      res.end();
    } else if (path === '/to-other-port') {
      res.writeHead(302, { location: 'https://ejemplo.com:6379/' });
      res.end();
    } else if (path.startsWith('/hops/')) {
      const left = Number(path.slice('/hops/'.length));
      res.writeHead(302, {
        location: left === 0 ? '/page' : `/hops/${String(left - 1)}`,
      });
      res.end();
    } else if (path === '/endless-head') {
      // The whole head and then a body that never ends: it has to stop at </head>.
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><head><meta property="og:title" content="Ya"></head><body>');
      const drip = setInterval(() => {
        res.write('x'.repeat(1024));
      }, 20);
      res.on('close', () => {
        clearInterval(drip);
      });
    } else if (path === '/huge') {
      // No </head>: it stops at the byte cap.
      res.writeHead(200, { 'content-type': 'text/html' });
      res.write('<html><head>');
      const drip = setInterval(() => {
        res.write('<meta name="x" content="y">'.repeat(2000));
      }, 5);
      res.on('close', () => {
        clearInterval(drip);
      });
    } else if (path === '/silent') {
      // Accepts the connection and never answers.
    } else if (path === '/missing') {
      res.writeHead(404);
      res.end();
    } else {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${String(port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

const options: FetchOptions = { allowLocal: true, maxBytes: () => 1024 * 1024, untilHeadEnd: true };

describe('safeFetch', () => {
  it('without permitirLocal, not even the machine itself', async () => {
    await expect(safeFetch(`${base}/page`, { ...options, allowLocal: false })).rejects.toThrow(
      FetchFailure,
    );
    await expect(
      safeFetch('http://127.0.0.1/page', { ...options, allowLocal: false }),
    ).rejects.toThrow(/closed address/);
  });

  it('requests the page with our User-Agent and without cookies', async () => {
    const response = await safeFetch(`${base}/page`, options);
    expect(response.status).toBe(200);
    expect(response.type).toBe('text/html');
    expect(response.charset).toBe('utf-8');
    expect(response.body.toString()).toContain('<title>Hola</title>');
    const request = received.findLast((r) => r.path === '/page');
    expect(request?.headers['user-agent']).toBe(USER_AGENT);
    expect(request?.headers.cookie).toBeUndefined();
  });

  it('does not follow a redirect to the cloud metadata or to the internal network', async () => {
    await expect(safeFetch(`${base}/to-metadata`, options)).rejects.toThrow(/closed address/);
    await expect(safeFetch(`${base}/to-other-network`, options)).rejects.toThrow(/closed address/);
    await expect(safeFetch(`${base}/to-other-port`, options)).rejects.toThrow(/port/);
  });

  it('follows three redirects at most', async () => {
    // /hops/2 → /hops/1 → /hops/0 → /page: three hops.
    await expect(safeFetch(`${base}/hops/2`, options)).resolves.toMatchObject({
      status: 200,
    });
    await expect(safeFetch(`${base}/hops/3`, options)).rejects.toThrow(/too many redirects/);
  });

  it('connects to the checked address, without asking DNS again (rebinding)', async () => {
    // This name's DNS answers the machine itself the first time and the internal network
    // afterwards. `ejemplo.klang.test` doesn't exist in any real DNS: if the connection
    // resolved the name again on its own, it would get nowhere. It gets there, and with the
    // name in `Host`: it connected to the checked address, the first one.
    const answers = ['127.0.0.1', '10.0.0.1'];
    let questions = 0;
    const resolver: Resolver = () => {
      const address = answers[Math.min(questions, 1)] ?? '10.0.0.1';
      questions++;
      return Promise.resolve([{ address, family: 4 }]);
    };
    const response = await safeFetch(`http://ejemplo.klang.test:${String(port)}/page`, {
      ...options,
      resolver,
    });
    expect(response.status).toBe(200);
    expect(questions).toBe(1);
    expect(received.findLast((r) => r.path === '/page')?.headers.host).toBe(
      `ejemplo.klang.test:${String(port)}`,
    );

    // And if the one DNS answers at check time is the bad one, it doesn't connect.
    await expect(
      safeFetch(`http://ejemplo.klang.test/page`, {
        ...options,
        resolver: () => Promise.resolve([{ address: '10.0.0.1', family: 4 }]),
      }),
    ).rejects.toThrow(/closed address/);
  });

  it('every redirect goes through DNS and the check again', async () => {
    const asked: string[] = [];
    const resolver: Resolver = (host) => {
      asked.push(host);
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    };
    await safeFetch(`http://uno.klang.test:${String(port)}/hops/1`, {
      ...options,
      resolver,
    });
    // Three requests (/hops/1, /hops/0, /page), three checks.
    expect(asked).toEqual(['uno.klang.test', 'uno.klang.test', 'uno.klang.test']);
  });

  it('stops reading when it reaches </head>', async () => {
    const started = Date.now();
    const response = await safeFetch(`${base}/endless-head`, options);
    expect(response.body.toString()).toContain('og:title');
    expect(response.body.length).toBeLessThan(64 * 1024);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('does not read past the cap', async () => {
    const response = await safeFetch(`${base}/huge`, {
      ...options,
      maxBytes: () => 100_000,
    });
    expect(response.body.length).toBe(100_000);
  });

  it('gives up after 5 s (here, after whatever time it is told)', async () => {
    const started = Date.now();
    await expect(safeFetch(`${base}/silent`, { ...options, timeoutMs: 300 })).rejects.toThrow(
      /took too long/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a 404 is a permanent failure; a 500, a transient one', async () => {
    const missing = await safeFetch(`${base}/missing`, options).catch((e: unknown) => e);
    expect(missing).toMatchObject({ permanent: true, status: 404 });
    const broken = await safeFetch(`${base}/broken`, options).catch((e: unknown) => e);
    expect(broken).toMatchObject({ permanent: false, status: 500 });
  });
});

describe('safePost (an interactions URL, 0.0.26)', () => {
  let server: Server;
  let base: string;
  let seen: { method: string; headers: IncomingHttpHeaders; body: string } | null = null;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen = {
          method: request.method ?? '',
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        if (request.url === '/redirect') {
          response.writeHead(307, { location: 'http://169.254.169.254/' }).end();
        } else if (request.url === '/big') {
          response.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(5000));
        } else if (request.url === '/silent') {
          // Never answers.
        } else {
          response.writeHead(401, { 'content-type': 'text/plain' }).end('bad signature');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const post = (path: string, extra: Partial<Parameters<typeof safePost>[1]> = {}) =>
    safePost(new URL(`${base}${path}`), {
      body: '{"type":1}',
      headers: { 'content-type': 'application/json', 'x-signature-ed25519': 'ab' },
      signal: AbortSignal.timeout(2000),
      maxBytes: 1000,
      allowLocal: true,
      ...extra,
    });

  it('sends the exact body and headers, and any status comes back', async () => {
    const answer = await post('/any');
    expect(answer.status).toBe(401);
    expect(answer.body.toString()).toBe('bad signature');
    expect(seen).toMatchObject({ method: 'POST', body: '{"type":1}' });
    expect(seen?.headers['x-signature-ed25519']).toBe('ab');
    expect(seen?.headers['content-length']).toBe('10');
  });

  it('never follows a redirect: the 3xx is the answer', async () => {
    const answer = await post('/redirect');
    expect(answer.status).toBe(307);
  });

  it('reads up to the cap and says it went over', async () => {
    const answer = await post('/big');
    expect(answer.tooLarge).toBe(true);
    expect(answer.body.length).toBe(1000);
  });

  it('the deadline cuts it', async () => {
    await expect(post('/silent', { signal: AbortSignal.timeout(300) })).rejects.toThrow(
      /took too long/,
    );
  });

  it('the machine itself only with allowLocal; a name pointing inside, never', async () => {
    // Its port is refused first, before even looking at the address.
    await expect(post('/any', { allowLocal: false })).rejects.toThrow(/port .* not allowed/);
    const inside: Resolver = () => Promise.resolve([{ address: '10.0.0.7', family: 4 }]);
    await expect(
      safePost(new URL('https://bot.example.com/i'), {
        body: '{}',
        headers: {},
        signal: AbortSignal.timeout(1000),
        maxBytes: 10,
        resolver: inside,
      }),
    ).rejects.toThrow(/closed address/);
  });
});

describe('safeFetchOnce (a self-hosted install’s image proxy, 0.0.30)', () => {
  it('asks once and gives the answer as the fetch API does, body included', async () => {
    const response = await safeFetchOnce(new Request(`${base}/page`), { allowLocal: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toContain('<title>Hola</title>');
  });

  it('never follows a redirect: the proxy checks each one itself', async () => {
    const response = await safeFetchOnce(new Request(`${base}/to-metadata`), { allowLocal: true });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('http://169.254.169.254/latest/meta-data/');
  });

  it('a name pointing inside, or the machine itself without allowLocal, never', async () => {
    const inside: Resolver = () => Promise.resolve([{ address: '10.0.0.7', family: 4 }]);
    await expect(
      safeFetchOnce(new Request('https://images.example.com/a.png'), { resolver: inside }),
    ).rejects.toThrow(/closed address/);
    await expect(safeFetchOnce(new Request('http://127.0.0.1/a.png'))).rejects.toThrow(
      /closed address/,
    );
  });
});

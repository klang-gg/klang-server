import { imageProxyAddress } from '@klang/shared/image-proxy';
import {
  MAX_IMAGE_BYTES,
  USER_AGENT,
  handleImageRequest,
  signatureOf,
  sniffImageType,
  type ImageCache,
  type ProxyDeps,
} from '@klang/shared/image-proxy-handler';
import { describe, expect, it } from 'vitest';

const KEY = 'klang-dev-image-proxy-key-0001-not-for-production';
const ORIGIN = 'https://img.klangcdn.com';

/** The vector `@klang/shared` pins (image-proxy.test.ts) and the API signs the same way. */
const VECTOR = {
  url: 'https://example.com/a.png',
  address: `${ORIGIN}/c2eZnZsDz69AY4lH_6C-JA/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw`,
};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const GIF = new TextEncoder().encode('GIF89a\u0001\u0000\u0001\u0000\u0000\u0000');
const AVIF = new Uint8Array([0, 0, 0, 28, ...new TextEncoder().encode('ftypavif'), 0, 0, 0, 0]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');

async function addressOf(url: string): Promise<string> {
  return imageProxyAddress(ORIGIN, await signatureOf(KEY, url), url);
}

class MemoryCache implements ImageCache {
  readonly entries = new Map<string, Response>();
  match(request: Request): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(request.url)?.clone());
  }
  async put(request: Request, response: Response): Promise<void> {
    // Like Cloudflare's, it reads the whole body: a cut one fails.
    const body = await response.arrayBuffer();
    this.entries.set(request.url, new Response(body, response));
  }
}

interface Setup {
  readonly upstream: (request: Request) => Response | Promise<Response>;
  readonly cache?: MemoryCache | null;
  readonly limited?: boolean;
}

function setup({ upstream, cache = new MemoryCache(), limited = false }: Setup) {
  const requests: Request[] = [];
  const pending: Promise<unknown>[] = [];
  const deps: ProxyDeps = {
    key: KEY,
    fetch: (request) => {
      requests.push(request);
      return Promise.resolve(upstream(request));
    },
    cache,
    waitUntil: (promise) => {
      pending.push(promise);
    },
    limiter: {
      limit: () => Promise.resolve({ success: !limited }),
    },
    clientIp: '203.0.113.7',
  };
  const get = async (address: string, init?: RequestInit) => {
    const response = await handleImageRequest(new Request(address, init), deps);
    await Promise.all(pending.splice(0));
    return response;
  };
  return { deps, requests, get, cache };
}

function image(
  bytes: Uint8Array<ArrayBuffer>,
  type = 'image/png',
  headers: Record<string, string> = {},
) {
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': type,
      'content-length': String(bytes.byteLength),
      'set-cookie': 'tracker=1',
      'x-powered-by': 'something',
      ...headers,
    },
  });
}

describe('the signature', () => {
  it('is the API’s: the pinned vector', async () => {
    expect(await addressOf(VECTOR.url)).toBe(VECTOR.address);
  });

  it('serves a signed address; refuses one signed with another key or for another URL', async () => {
    const { get, requests } = setup({ upstream: () => image(PNG) });
    expect((await get(VECTOR.address)).status).toBe(200);

    const other = imageProxyAddress(
      ORIGIN,
      await signatureOf('another-key'.repeat(4), VECTOR.url),
      VECTOR.url,
    );
    expect((await get(other)).status).toBe(403);
    // The signature of one URL with the path of another.
    const forged = VECTOR.address.replace(
      'aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw',
      'aHR0cHM6Ly9ldmlsLmV4YW1wbGUvYS5wbmc',
    );
    expect((await get(forged)).status).toBe(403);
    expect(requests).toHaveLength(1);
  });

  it('nothing that isn’t an address, and nothing without the key', async () => {
    const { get, deps, requests } = setup({ upstream: () => image(PNG) });
    for (const path of ['/', '/favicon.ico', '/x/y', `/c2eZnZsDz69AY4lH_6C-JA`]) {
      expect((await get(`${ORIGIN}${path}`)).status, path).toBe(404);
    }
    const withoutKey = await handleImageRequest(new Request(VECTOR.address), {
      ...deps,
      key: undefined,
    });
    expect(withoutKey.status).toBe(404);
    expect(requests).toHaveLength(0);
  });

  it('only GET and HEAD', async () => {
    const { get } = setup({ upstream: () => image(PNG) });
    const post = await get(VECTOR.address, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
    const head = await get(VECTOR.address, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
  });
});

describe('the source', () => {
  it('asks without cookies, credentials or referrer, with its own User-Agent', async () => {
    const { get, requests } = setup({ upstream: () => image(PNG) });
    await get(VECTOR.address, {
      headers: { cookie: 'session=secret', referer: 'https://app.klang.gg/x', authorization: 'y' },
    });
    const [sent] = requests;
    expect(sent?.url).toBe(VECTOR.url);
    expect(sent?.headers.get('user-agent')).toBe(USER_AGENT);
    expect(sent?.headers.get('cookie')).toBeNull();
    expect(sent?.headers.get('referer')).toBeNull();
    expect(sent?.headers.get('authorization')).toBeNull();
    expect(sent?.redirect).toBe('manual');
  });

  it('never Discord’s CDNs nor the reader’s network, even signed', async () => {
    const { get, requests } = setup({ upstream: () => image(PNG) });
    for (const url of [
      'https://cdn.discordapp.com/avatars/1/a.png',
      'https://media.discordapp.net/attachments/1/2/a.png',
      'https://images-ext-1.discordapp.net/external/x.png',
      'https://192.168.1.1/a.png',
      'https://localhost/a.png',
      'http://example.com/a.png',
    ]) {
      expect((await get(await addressOf(url))).status, url).toBe(404);
    }
    expect(requests).toHaveLength(0);
  });

  it('follows up to 3 redirects, checking each one', async () => {
    const hops = (count: number, last: string) => (request: Request) => {
      const step = Number(new URL(request.url).searchParams.get('step') ?? '0');
      if (step < count) {
        const next = step + 1 === count ? last : `https://example.com/r?step=${String(step + 1)}`;
        return new Response(null, { status: 302, headers: { location: next } });
      }
      return image(PNG);
    };
    const three = setup({ upstream: hops(3, 'https://example.com/r?step=3') });
    expect((await three.get(await addressOf('https://example.com/r'))).status).toBe(200);
    expect(three.requests).toHaveLength(4);

    const four = setup({ upstream: hops(4, 'https://example.com/r?step=4') });
    expect((await four.get(await addressOf('https://example.com/r'))).status).toBe(404);
    expect(four.requests).toHaveLength(4);

    // A redirect to the reader's network or to Discord isn't followed.
    for (const target of ['https://10.0.0.1/a.png', 'https://cdn.discordapp.com/a.png']) {
      const inside = setup({
        upstream: () => new Response(null, { status: 301, headers: { location: target } }),
      });
      expect((await inside.get(await addressOf('https://example.com/r'))).status, target).toBe(404);
      expect(inside.requests).toHaveLength(1);
    }
  });

  it('only real images: the content-type and the first bytes', async () => {
    const cases: [Uint8Array<ArrayBuffer>, string, number][] = [
      [PNG, 'image/png', 200],
      [GIF, 'image/gif', 200],
      [AVIF, 'image/avif', 200],
      // An HTML page that says it's an image, an SVG and a PNG served as text.
      [new TextEncoder().encode('<html><script>alert(1)</script>'), 'image/png', 404],
      [SVG, 'image/svg+xml', 404],
      [PNG, 'text/html', 404],
      [PNG, 'image/svg+xml', 404],
    ];
    for (const [bytes, type, status] of cases) {
      const { get } = setup({ upstream: () => image(bytes, type) });
      const response = await get(await addressOf(`https://example.com/${type}/${String(status)}`));
      expect(response.status, type).toBe(status);
    }
    // Served with the type of its bytes, not the one the source says.
    const lying = setup({ upstream: () => image(GIF, 'image/png') });
    const response = await lying.get(VECTOR.address);
    expect(response.headers.get('content-type')).toBe('image/gif');
  });

  it('keeps only the length of the source’s headers and sets its own', async () => {
    const { get } = setup({ upstream: () => image(PNG) });
    const response = await get(VECTOR.address);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(response.headers.get('content-length')).toBe(String(PNG.byteLength));
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
  });

  it('at most 8 MB: a larger length is refused, and a longer body is cut and not cached', async () => {
    const big = setup({
      upstream: () => image(PNG, 'image/png', { 'content-length': String(MAX_IMAGE_BYTES + 1) }),
    });
    expect((await big.get(VECTOR.address)).status).toBe(404);

    // Without a length, the stream counts: past the cap it errors.
    const chunk = new Uint8Array(1024 * 1024);
    const endless = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG);
      },
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const cache = new MemoryCache();
    const long = setup({
      cache,
      upstream: () => new Response(endless, { headers: { 'content-type': 'image/png' } }),
    });
    const response = await handleImageRequest(new Request(VECTOR.address), long.deps);
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow();
    expect(cache.entries.size).toBe(0);
  });

  it('failures: the source’s 404 for an hour, its 5xx or a timeout for a minute', async () => {
    const missing = setup({ upstream: () => new Response('no', { status: 404 }) });
    const notFound = await missing.get(VECTOR.address);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('cache-control')).toBe('public, max-age=3600');

    const down = setup({ upstream: () => new Response('down', { status: 503 }) });
    const failing = await down.get(VECTOR.address);
    expect(failing.status).toBe(502);
    expect(failing.headers.get('cache-control')).toBe('public, max-age=60');

    const offline = setup({ upstream: () => Promise.reject(new TypeError('network')) });
    expect((await offline.get(VECTOR.address)).status).toBe(502);
  });
});

describe('the cache', () => {
  it('a popular image is fetched once', async () => {
    const { get, requests, cache } = setup({ upstream: () => image(PNG) });
    for (let i = 0; i < 3; i++) {
      const response = await get(`${VECTOR.address}?v=${String(i)}`);
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    }
    expect(requests).toHaveLength(1);
    // The key is the address without the query.
    expect([...(cache?.entries.keys() ?? [])]).toEqual([VECTOR.address]);
  });

  it('the guard per IP only stops what isn’t cached', async () => {
    const cache = new MemoryCache();
    const first = setup({ cache, upstream: () => image(PNG) });
    expect((await first.get(VECTOR.address)).status).toBe(200);
    const limited = setup({ cache, limited: true, upstream: () => image(PNG) });
    expect((await limited.get(VECTOR.address)).status).toBe(200);
    const other = await limited.get(await addressOf('https://example.com/b.png'));
    expect(other.status).toBe(429);
    expect(other.headers.get('retry-after')).toBe('60');
    expect(limited.requests).toHaveLength(0);
  });
});

describe('sniffImageType', () => {
  it('PNG, JPEG, GIF, WebP and AVIF; nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageType(GIF)).toBe('image/gif');
    expect(sniffImageType(new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe(
      'image/webp',
    );
    expect(sniffImageType(AVIF)).toBe('image/avif');
    expect(sniffImageType(SVG)).toBeNull();
    expect(sniffImageType(new Uint8Array())).toBeNull();
  });
});

import { compatId, imageHash } from '@klang/bot-api';
import {
  CLIENT_CACHE_CONTROL,
  EDGE_CACHE_SECONDS,
  handleMediaRequest,
  type MediaCache,
  type MediaDeps,
  type RateLimiter,
} from '@klang/bot-api/media-cdn';
import { describe, expect, it } from 'vitest';

import { originStorage } from './origin-storage.js';

const HOST = 'https://media.klangcdn.com';
const CDN = 'https://cdn.klangcdn.com';
const USER = '247329466613760001';
const GUILD = '247329466613760002';
const BOT = '247329466613760003';
const EMOJI = '247329466613760004';
const FILE = '247329466613760100';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 9]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2]);
const HTML = new TextEncoder().encode('<html><script>alert(1)</script></html>');

/** The bucket, with what the API stores where it stores it (apps/api/src/avatars.ts, emojis.ts). */
const OBJECTS: Record<string, Uint8Array> = {
  [`avatars/${USER}/a_${FILE}.gif`]: GIF,
  [`banners/${USER}/${FILE}.webp`]: WEBP,
  [`iconos/${GUILD}/${FILE}.png`]: PNG, // spanish-ok: R2 prefix of the objects already stored
  [`banners-de-servidor/${GUILD}/${FILE}.png`]: PNG, // spanish-ok: R2 prefix
  [`app-icons/${BOT}/${FILE}.png`]: PNG,
  [`emojis/${EMOJI}`]: WEBP,
  // What must never come out of here, even if a path reached it.
  [`adjuntos/${USER}/${FILE}-abcdefghijklmnopqrstuv.png`]: PNG, // spanish-ok: R2 prefix
  [`pending/avatars/${USER}/${FILE}.png`]: PNG,
  // An object of an image folder that isn't an image (it can't happen; if it did, nothing).
  [`avatars/${USER}/${FILE}.png`]: HTML,
};

interface Harness {
  readonly deps: MediaDeps;
  readonly reads: string[];
  readonly cached: Map<string, Response>;
  readonly pending: Promise<unknown>[];
}

function harness(
  options: { cache?: boolean; limiter?: RateLimiter; failing?: boolean } = {},
): Harness {
  const reads: string[] = [];
  const cached = new Map<string, Response>();
  const pending: Promise<unknown>[] = [];
  const cache: MediaCache = {
    match: (request) => Promise.resolve(cached.get(request.url)?.clone()),
    put: async (request, response) => {
      cached.set(request.url, new Response(await response.arrayBuffer(), response));
    },
  };
  return {
    reads,
    cached,
    pending,
    deps: {
      storage: {
        get(key) {
          reads.push(key);
          if (options.failing === true) return Promise.reject(new Error('down'));
          const bytes = OBJECTS[key];
          if (bytes === undefined) return Promise.resolve(null);
          return Promise.resolve({
            body: new Response(bytes.slice()).body as ReadableStream<Uint8Array>,
            size: bytes.byteLength,
            etag: '"e1"',
          });
        },
      },
      cache: options.cache === false ? null : cache,
      waitUntil: (promise) => pending.push(promise),
      limiter: options.limiter,
      clientIp: '203.0.113.7',
    },
  };
}

async function get(h: Harness, path: string, method = 'GET'): Promise<Response> {
  const response = await handleMediaRequest(new Request(`${HOST}${path}`, { method }), h.deps);
  await Promise.all(h.pending);
  return response;
}

async function bytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}

function hashOf(key: string): string {
  const hash = imageHash(`${CDN}/${key}`);
  if (hash === null) throw new Error(`no hash for ${key}`);
  return hash;
}

function expectSafeHeaders(response: Response): void {
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
  expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  expect(response.headers.get('set-cookie')).toBeNull();
}

describe('the paths bot libraries build', () => {
  it('a person’s animated avatar, as discord.js asks for it: the stored GIF, with its type', async () => {
    const h = harness();
    const key = `avatars/${USER}/a_${FILE}.gif`;
    const response = await get(h, `/avatars/${compatId(USER)}/${hashOf(key)}.gif?size=4096`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/gif');
    expect(response.headers.get('content-length')).toBe(String(GIF.byteLength));
    expect(response.headers.get('cache-control')).toBe(CLIENT_CACHE_CONTROL);
    expect(response.headers.get('etag')).toBe('"e1"');
    expectSafeHeaders(response);
    expect(await bytes(response)).toEqual(GIF);
    expect(h.reads).toEqual([key]);
  });

  it('the extension and the size asked for are ignored: the stored file, as it is', async () => {
    const key = `iconos/${GUILD}/${FILE}.png`; // spanish-ok: R2 prefix
    for (const ask of ['png', 'webp', 'jpg', 'jpeg', 'gif'].flatMap((x) => [x, `${x}?size=16`])) {
      const h = harness({ cache: false });
      const response = await get(h, `/icons/${compatId(GUILD)}/${hashOf(key)}.${ask}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(await bytes(response)).toEqual(PNG);
      expect(h.reads).toEqual([key]);
    }
  });

  it('banners (a person’s and a server’s), a bot’s avatar, an app’s icon and an emoji', async () => {
    const cases: [string, string, string, string][] = [
      ['banners', USER, `banners/${USER}/${FILE}.webp`, 'image/webp'],
      ['banners', GUILD, `banners-de-servidor/${GUILD}/${FILE}.png`, 'image/png'], // spanish-ok: R2 prefix
      ['avatars', BOT, `app-icons/${BOT}/${FILE}.png`, 'image/png'],
      ['app-icons', BOT, `app-icons/${BOT}/${FILE}.png`, 'image/png'],
    ];
    for (const [route, id, key, type] of cases) {
      const h = harness();
      const response = await get(h, `/${route}/${compatId(id)}/${hashOf(key)}.png`);
      expect(response.status, key).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(h.reads).toEqual([key]);
    }
    const h = harness();
    const emoji = await get(h, `/emojis/${compatId(EMOJI)}.png?size=48&quality=lossless`);
    expect(emoji.status).toBe(200);
    expect(emoji.headers.get('content-type')).toBe('image/webp');
    expect(h.reads).toEqual([`emojis/${EMOJI}`]);
  });

  it('a default avatar: a PNG made here, never read from the bucket', async () => {
    const h = harness();
    const response = await get(h, '/embed/avatars/3.png');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe(CLIENT_CACHE_CONTROL);
    expectSafeHeaders(response);
    const png = await bytes(response);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(response.headers.get('content-length')).toBe(String(png.byteLength));
    expect(h.reads).toEqual([]);
  });
});

describe('what never comes out', () => {
  it('unknown prefixes, attachments, pending uploads and `..`: 404, without reading the bucket', async () => {
    const h = harness();
    const id = compatId(USER);
    for (const path of [
      '/',
      '/favicon.ico',
      `/adjuntos/${USER}/${FILE}-abcdefghijklmnopqrstuv.png`, // spanish-ok: R2 prefix
      `/attachments/${id}/${FILE}/x.png`,
      `/pending/avatars/${USER}/${FILE}.png`,
      `/avatars/${id}/../../adjuntos/${USER}/${FILE}-abcdefghijklmnopqrstuv.png`, // spanish-ok
      `/avatars/%2e%2e/%2E%2E/pending/avatars/${USER}/${FILE}.png`,
      `/avatars/${id}/..%2f..%2fpending%2favatars%2f${USER}%2f${FILE}_png.png`,
      `/avatars/${id}%2f..%2f..%2fadjuntos/${FILE}_png.png`, // spanish-ok: R2 prefix
      `/emojis/..%2f..%2fadjuntos%2f${USER}.png`, // spanish-ok: R2 prefix
      `/guilds/${compatId(GUILD)}/users/${id}/avatars/${FILE}_png.png`,
      `/role-icons/${id}/${FILE}_png.png`,
      `/avatars/${id}/${FILE}.png`, // a 0.0.26 hash
      `/emojis/${compatId(EMOJI)}.svg`,
      '/embed/avatars/6.png',
    ]) {
      const response = await get(h, path);
      expect(response.status, path).toBe(404);
      expectSafeHeaders(response);
      expect(await response.text()).toBe('');
    }
    expect(h.reads).toEqual([]);
  });

  it('an object that isn’t an image: 404, and never its bytes nor a type from elsewhere', async () => {
    const h = harness();
    const key = `avatars/${USER}/${FILE}.png`;
    const response = await get(h, `/avatars/${compatId(USER)}/${hashOf(key)}.png`);
    expect(h.reads).toEqual([key]);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBeNull();
    expect(await response.text()).toBe('');
  });

  it('an object that doesn’t exist: 404, cached a few minutes', async () => {
    const h = harness();
    const path = `/avatars/${compatId(USER)}/9${FILE.slice(1)}_png.png`;
    const first = await get(h, path);
    const second = await get(h, path);
    expect(first.status).toBe(404);
    expect(second.status).toBe(404);
    expect(h.reads).toHaveLength(1);
    expect(first.headers.get('cache-control')).toBe('public, max-age=300');
  });

  it('only GET, HEAD and the CORS preflight', async () => {
    const h = harness();
    const key = `avatars/${USER}/a_${FILE}.gif`;
    const path = `/avatars/${compatId(USER)}/${hashOf(key)}.gif`;
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await get(h, path, method);
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    }
    const preflight = await get(h, path, 'OPTIONS');
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, HEAD');
    const head = await get(h, path, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('image/gif');
    expect(head.body).toBeNull();
  });
});

describe('the cache', () => {
  it('one read of the bucket per object, a day at the edge and a year at the client', async () => {
    const h = harness();
    const key = `avatars/${USER}/a_${FILE}.gif`;
    const hash = hashOf(key);
    const first = await get(h, `/avatars/${compatId(USER)}/${hash}.gif?size=64`);
    // Another extension, another size, the internal id: the same entry.
    const second = await get(h, `/avatars/${USER}/${hash}.webp?size=1024`);
    expect(await bytes(first)).toEqual(GIF);
    expect(await bytes(second)).toEqual(GIF);
    expect(second.headers.get('cache-control')).toBe(CLIENT_CACHE_CONTROL);
    expect(second.headers.get('content-type')).toBe('image/gif');
    expect(h.reads).toEqual([key]);
    expect([...h.cached.keys()]).toEqual([`${HOST}/${key}`]);
    expect(h.cached.get(`${HOST}/${key}`)?.headers.get('cache-control')).toBe(
      `public, max-age=${String(EDGE_CACHE_SECONDS)}`,
    );
  });

  it('a bucket that doesn’t answer: 502, not cached', async () => {
    const h = harness({ failing: true });
    const key = `avatars/${USER}/a_${FILE}.gif`;
    const response = await get(h, `/avatars/${compatId(USER)}/${hashOf(key)}.gif`);
    expect(response.status).toBe(502);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(h.cached.size).toBe(0);
  });

  it('the guard per IP counts only reads of the bucket', async () => {
    let calls = 0;
    const limiter: RateLimiter = {
      limit: () => {
        calls++;
        return Promise.resolve({ success: calls <= 1 });
      },
    };
    const h = harness({ limiter });
    const key = `avatars/${USER}/a_${FILE}.gif`;
    const path = `/avatars/${compatId(USER)}/${hashOf(key)}.gif`;
    expect((await get(h, path)).status).toBe(200);
    // From the cache: the guard isn't asked.
    expect((await get(h, path)).status).toBe(200);
    expect(calls).toBe(1);
    const other = `/emojis/${compatId(EMOJI)}.png`;
    const blocked = await get(h, other);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('60');
    expect(h.reads).toEqual([key]);
  });
});

describe('originStorage (development, MinIO)', () => {
  it('reads the public base URL, and a 404 or 403 is no object', async () => {
    const asked: string[] = [];
    const storage = originStorage('http://localhost:9000/klang-attachments/', (request) => {
      asked.push(request.url);
      if (request.url.endsWith('/missing'))
        return Promise.resolve(new Response(null, { status: 404 }));
      if (request.url.endsWith('/denied'))
        return Promise.resolve(new Response(null, { status: 403 }));
      if (request.url.endsWith('/down'))
        return Promise.resolve(new Response(null, { status: 500 }));
      return Promise.resolve(
        new Response(PNG.slice(), { headers: { 'content-length': '15', etag: '"x"' } }),
      );
    });
    const found = await storage.get(`emojis/${EMOJI}`);
    expect(found?.size).toBe(15);
    expect(found?.etag).toBe('"x"');
    expect(asked[0]).toBe(`http://localhost:9000/klang-attachments/emojis/${EMOJI}`);
    expect(await storage.get('missing')).toBeNull();
    expect(await storage.get('denied')).toBeNull();
    await expect(storage.get('down')).rejects.toThrow('500');
  });
});

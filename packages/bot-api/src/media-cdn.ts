/**
 * The compatible CDN (Klang 0.0.27; docs/12, 12.6, and docs/09 and docs/10, their sections on it):
 * what `media.klangcdn.com` does with a request. Without Cloudflare's globals, so the tests call it
 * with a fake storage and cache (`apps/media-cdn/src/media.test.ts`); the Worker (`apps/media-cdn`)
 * plugs in the real ones, and so does the API of a self-hosted install, which serves the same paths
 * itself (0.0.30, docs/14; `apps/api/src/self-media.ts`).
 *
 * 1. Only `GET`/`HEAD` (and `OPTIONS`, for CORS). The path is read by `mediaObjectOf`
 *    (`@klang/bot-api/cdn`): the routes bot libraries build (`avatars/`, `icons/`, `banners/`,
 *    `app-icons/`, `emojis/`, `stickers/`, `embed/avatars/`) with compatible ids and our hashes,
 *    each one to one key of the folders of public images. Anything else, 404: attachments, pending
 *    uploads and every other prefix can't be reached, nor `..` in any encoding.
 * 2. The extension asked for and `?size=` are ignored: the stored file is served as it is, at its
 *    size (decided: no Cloudflare Images, docs/12, 16).
 * 3. Only an image: its type comes from its first bytes (PNG, JPEG, GIF or WebP), never from the
 *    request nor from what was stored; anything else is a 404.
 * 4. From Cloudflare's cache if it's there (the Cache API, per data centre, a day); if not, from
 *    the bucket, with a cheap guard per IP on what isn't cached. A file never changes under its
 *    key (a new image is a new key), so the client keeps it a year (`immutable`).
 * 5. Headers: the image's type and length, `nosniff`, a CSP that lets nothing run,
 *    `Cross-Origin-Resource-Policy: cross-origin` and CORS for any origin, without credentials.
 */
import { contentTypeOf, detectImageFormat, IMAGE_SIGNATURE_LENGTH } from '@klang/shared/images';

import { mediaObjectOf } from './cdn.js';
import { defaultAvatarPng } from './default-avatars.js';

/** What the client keeps: a year, `immutable` (a key's file never changes). */
export const CLIENT_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/**
 * What Cloudflare's cache keeps: a day. Shorter than the client's, so that an image removed from
 * the bucket (deleted, or removed by the team) stops being served from here within a day.
 */
export const EDGE_CACHE_SECONDS = 24 * 60 * 60;
/** A miss (no such object, or not an image): five minutes without asking the bucket again. */
export const MISS_CACHE_SECONDS = 5 * 60;

/** An object read from the bucket. */
export interface StoredObject {
  readonly body: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly etag: string | null;
}

/** The bucket: the R2 binding in the Worker, the public bucket by HTTP in development. */
export interface MediaStorage {
  /** `null` if there's no such object. Throws if the bucket can't be reached. */
  get(key: string): Promise<StoredObject | null>;
}

/** What `caches.default` offers and this uses. */
export interface MediaCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/** Cloudflare's rate limiting binding (wrangler.jsonc, `ratelimits`). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface MediaDeps {
  readonly storage: MediaStorage;
  readonly cache: MediaCache | null;
  /** `ctx.waitUntil`: storing in the cache doesn't delay the answer. */
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly limiter?: RateLimiter | undefined;
  /** `CF-Connecting-IP`. */
  readonly clientIp: string | null;
}

/** Every answer carries these. CORS like the bucket's own domain, for any origin and no cookies. */
const BASE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  // Opened on its own, an image runs nothing; and if something isn't an image, even less.
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'cross-origin',
  'referrer-policy': 'no-referrer',
  'access-control-allow-origin': '*',
};

function plain(status: number, cacheControl: string, extra: Record<string, string> = {}): Response {
  return new Response(null, {
    status,
    headers: { ...BASE_HEADERS, 'cache-control': cacheControl, ...extra },
  });
}

function notFound(): Response {
  return plain(404, `public, max-age=${String(MISS_CACHE_SECONDS)}`);
}

function withoutBody(response: Response): Response {
  void response.body?.cancel();
  return new Response(null, { status: response.status, headers: response.headers });
}

/** The same answer with other caching: the client's on the way out, the edge's into the cache. */
function withCacheControl(response: Response, cacheControl: string): Response {
  const headers = new Headers(response.headers);
  headers.set('cache-control', cacheControl);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * The body's first bytes, and a stream that gives the whole body again (those bytes first): the
 * type is read from them before answering.
 */
async function peek(
  body: ReadableStream<Uint8Array>,
  length: number,
): Promise<{ start: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  while (read < length) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    read += value.byteLength;
  }
  const start = new Uint8Array(read);
  let offset = 0;
  for (const chunk of chunks) {
    start.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (start.byteLength > 0) controller.enqueue(start);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await reader.cancel();
    },
  });
  return { start, stream };
}

/** An object of the bucket as an answer, or a 404 if it isn't there or isn't an image. */
async function fromStorage(key: string, deps: MediaDeps): Promise<Response> {
  let object: StoredObject | null;
  try {
    object = await deps.storage.get(key);
  } catch {
    // The bucket didn't answer: it may next time, so nothing is cached.
    return plain(502, 'no-store');
  }
  if (object === null) return notFound();
  const { start, stream } = await peek(object.body, IMAGE_SIGNATURE_LENGTH);
  const format = detectImageFormat(start);
  if (format === null) {
    await stream.cancel();
    return notFound();
  }
  const headers: Record<string, string> = {
    ...BASE_HEADERS,
    'content-type': contentTypeOf(format),
    'cache-control': CLIENT_CACHE_CONTROL,
  };
  if (Number.isInteger(object.size) && object.size > 0) {
    headers['content-length'] = String(object.size);
  }
  if (object.etag !== null) headers['etag'] = object.etag;
  return new Response(stream, { status: 200, headers });
}

async function defaultAvatar(index: number): Promise<Response> {
  const png = await defaultAvatarPng(index);
  return new Response(png.slice(), {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'content-type': 'image/png',
      'content-length': String(png.byteLength),
      'cache-control': CLIENT_CACHE_CONTROL,
    },
  });
}

export async function handleMediaRequest(request: Request, deps: MediaDeps): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return plain(204, 'public, max-age=86400', {
      'access-control-allow-methods': 'GET, HEAD',
      'access-control-max-age': '86400',
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return plain(405, 'no-store', { allow: 'GET, HEAD, OPTIONS' });
  }
  const answer = (response: Response) =>
    request.method === 'HEAD' ? withoutBody(response) : response;

  const address = new URL(request.url);
  const object = mediaObjectOf(address.pathname);
  if (object === null) return answer(notFound());
  if (object.kind === 'default-avatar') return answer(await defaultAvatar(object.index));

  // One entry per object, whatever the extension, the size or the id's form asked for.
  const cacheKey = new Request(`${address.origin}/${object.key}`, { method: 'GET' });
  const cached = await deps.cache?.match(cacheKey);
  if (cached !== undefined) {
    return answer(cached.status === 200 ? withCacheControl(cached, CLIENT_CACHE_CONTROL) : cached);
  }

  if (deps.limiter !== undefined && deps.clientIp !== null) {
    const { success } = await deps.limiter.limit({ key: deps.clientIp });
    if (!success) return answer(plain(429, 'no-store', { 'retry-after': '60' }));
  }

  const response = await fromStorage(object.key, deps);
  if (deps.cache !== null && response.status !== 502) {
    const cache = deps.cache;
    const stored =
      response.status === 200
        ? withCacheControl(response.clone(), `public, max-age=${String(EDGE_CACHE_SECONDS)}`)
        : response.clone();
    deps.waitUntil(cache.put(cacheKey, stored).catch(() => undefined));
  }
  return answer(response);
}

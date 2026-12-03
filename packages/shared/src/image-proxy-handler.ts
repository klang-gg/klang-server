/**
 * The image proxy (Klang 0.0.25, docs/09 and docs/10, their image proxy sections): what
 * `img.klangcdn.com` does with a request. Without Cloudflare's globals, so the
 * tests call it with a fake upstream and cache (`apps/image-proxy/src/proxy.test.ts`); the Worker
 * (`apps/image-proxy/src/index.ts`) plugs in the real ones, and so does the API of a self-hosted
 * install, which serves the same proxy itself (0.0.30, docs/14; `apps/api/src/self-media.ts`).
 *
 * 1. Only `GET`/`HEAD` to `/<signature>/<base64url(url)>`, with the signature the API made with
 *    `IMAGE_PROXY_KEY` (HMAC-SHA256, 16 bytes). Anything else: 404 or 403. It isn't an open
 *    proxy: it only fetches what Klang put in a message.
 * 2. Only what Klang shows (`isBrowserImageUrl`): `https`, its usual port, an Internet host, never
 *    one of Discord's CDNs (docs/12, 1.4). Cloudflare's network can't reach anyone's private
 *    network anyway; the rule keeps the same shape as the API's.
 * 3. From Cloudflare's cache if it's there (the Cache API, per data centre). If not, with a cheap
 *    guard per IP (Cloudflare's rate limiting binding, if configured), it's fetched: 10 s in total,
 *    3 redirects at most (each one checked again), without cookies, credentials or referrer, and
 *    with our own User-Agent.
 * 4. Only a real image: the source's `content-type` has to be one (never SVG, which can carry
 *    scripts) and its first bytes too (PNG, JPEG, GIF, WebP or AVIF); it's served with the type
 *    of its bytes. At most 8 MB: a larger `content-length` is refused, and a body that goes past
 *    it is cut (and not cached).
 * 5. Of the source's headers only the length stays. Ours: a day of cache, `nosniff`, a CSP that
 *    lets nothing run, `Cross-Origin-Resource-Policy: cross-origin` (the app is on another site)
 *    and no referrer.
 */
import {
  IMAGE_PROXY_SIGNATURE_BYTES,
  base64UrlEncode,
  imageProxySigningInput,
  isBrowserImageUrl,
  parseImageProxyPath,
} from './image-proxy.js';
import { contentTypeOf, detectImageFormat } from './images.js';

/** The largest image served. Discord's embeds rarely go past 2-3 MB. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Redirects followed, each one checked again (the link previews' number). */
export const MAX_REDIRECTS = 3;
/** The whole fetch, from asking to the last byte. */
export const UPSTREAM_TIMEOUT_MS = 10_000;
/** How long an image stays in the browser's cache and in Cloudflare's. */
export const CACHE_SECONDS = 24 * 60 * 60;
/** A failure that won't fix itself (not an image, too big, 404): an hour without asking again. */
const LASTING_FAILURE_SECONDS = 60 * 60;
/** One that may (a timeout, a 5xx, a 429): a minute. */
const PASSING_FAILURE_SECONDS = 60;
/** Bytes needed to know the type: WebP and AVIF say it by the 12th. */
const SNIFF_BYTES = 12;

export const USER_AGENT = 'Mozilla/5.0 (compatible; Klangbot/1.0; image proxy; +https://klang.gg)';

/** Cloudflare's rate limiting binding (wrangler.jsonc, `ratelimits`). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** What `caches.default` offers and the proxy uses. */
export interface ImageCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface ProxyDeps {
  /** `IMAGE_PROXY_KEY`, the API's. Without it, nothing is served. */
  readonly key: string | undefined;
  /** The fetch to the source (the global `fetch` in the Worker). */
  readonly fetch: (request: Request) => Promise<Response>;
  readonly cache: ImageCache | null;
  /** `ctx.waitUntil`: storing in the cache doesn't delay the answer. */
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly limiter?: RateLimiter | undefined;
  /** `CF-Connecting-IP`. */
  readonly clientIp: string | null;
}

// --- The signature ---

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const keys = new Map<string, Promise<HmacKey>>();

function hmacKey(secret: string): Promise<HmacKey> {
  let key = keys.get(secret);
  if (key === undefined) {
    key = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    keys.set(secret, key);
  }
  return key;
}

/** The address' signature for a URL, as the API computes it (`apps/api/src/image-proxy.ts`). */
export async function signatureOf(secret: string, url: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), imageProxySigningInput(url));
  return base64UrlEncode(new Uint8Array(mac, 0, IMAGE_PROXY_SIGNATURE_BYTES));
}

/** Compares without leaving through the time how much of it was right. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

// --- Answers ---

const SAFE_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  // Opened on its own, an image runs nothing; and if something isn't an image, even less.
  'content-security-policy': "default-src 'none'; sandbox",
  'cross-origin-resource-policy': 'cross-origin',
  'referrer-policy': 'no-referrer',
};

function failure(status: number, cacheSeconds: number | null): Response {
  return new Response(null, {
    status,
    headers: {
      ...SAFE_HEADERS,
      'cache-control':
        cacheSeconds === null ? 'no-store' : `public, max-age=${String(cacheSeconds)}`,
    },
  });
}

function withoutBody(response: Response): Response {
  return new Response(null, { status: response.status, headers: response.headers });
}

/** Why the source's answer isn't served. */
class Refused extends Error {
  constructor(
    readonly status: number,
    readonly lasting: boolean,
  ) {
    super(`refused (${String(status)})`);
  }
}

// --- The source ---

/** Fetches the source, following its redirects by hand and checking each one. */
async function fetchSource(url: string, deps: ProxyDeps, signal: AbortSignal): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    const response = await deps.fetch(
      new Request(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        // No cookies, no credentials, no referrer: only what any client would send.
        headers: {
          accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9,*/*;q=0.1',
          'user-agent': USER_AGENT,
        },
      }),
    );
    if (response.status < 300 || response.status >= 400 || response.status === 304) {
      return response;
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (location === null || hop >= MAX_REDIRECTS) throw new Refused(404, true);
    let next: string;
    try {
      next = new URL(location, current).href;
    } catch {
      throw new Refused(404, true);
    }
    if (!isBrowserImageUrl(next)) throw new Refused(404, true);
    current = next;
  }
}

/** The type its first bytes say, if it's one of the images served. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const format = detectImageFormat(bytes);
  if (format !== null) return contentTypeOf(format);
  // AVIF: an ISO BMFF box `ftyp` with the `avif` (still) or `avis` (animated) brand.
  const box = String.fromCharCode(...bytes.subarray(4, 12));
  return box === 'ftypavif' || box === 'ftypavis' ? 'image/avif' : null;
}

/**
 * The body, checked: its first bytes are an image and it never goes past the cap. The stream it
 * returns starts with those bytes and errors (the client gets a cut image, the cache nothing) if
 * the source sends more than it may.
 */
async function checkedBody(
  body: ReadableStream<Uint8Array>,
): Promise<{ type: string; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  while (read < SNIFF_BYTES) {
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
  const type = sniffImageType(start);
  if (type === null || read > MAX_IMAGE_BYTES) {
    await reader.cancel();
    throw new Refused(404, true);
  }
  let total = read;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (start.byteLength > 0) controller.enqueue(start);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        controller.error(new Error('the image is larger than the cap'));
        return;
      }
      controller.enqueue(value);
    },
    async cancel() {
      await reader.cancel();
    },
  });
  return { type, stream };
}

/** A source's `content-type` that may be an image (never SVG). */
function isImageContentType(value: string | null): boolean {
  const type = (value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return type.startsWith('image/') && !type.includes('svg');
}

async function fromSource(url: string, deps: ProxyDeps): Promise<Response> {
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchSource(url, deps, signal);
  } catch (error) {
    if (error instanceof Refused) throw error;
    // The network or the time: it may work next time.
    throw new Refused(502, false);
  }
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    const passing = response.status === 429 || response.status >= 500;
    throw new Refused(passing ? 502 : 404, !passing);
  }
  const length = Number(response.headers.get('content-length') ?? Number.NaN);
  if (!isImageContentType(response.headers.get('content-type')) || length > MAX_IMAGE_BYTES) {
    await response.body.cancel();
    throw new Refused(404, true);
  }
  let checked: { type: string; stream: ReadableStream<Uint8Array> };
  try {
    checked = await checkedBody(response.body);
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused(502, false);
  }
  const headers: Record<string, string> = {
    ...SAFE_HEADERS,
    'content-type': checked.type,
    'cache-control': `public, max-age=${String(CACHE_SECONDS)}`,
  };
  // The length only if it's the body's (a compressed one is decoded on the way).
  if (Number.isInteger(length) && length > 0 && response.headers.get('content-encoding') === null) {
    headers['content-length'] = String(length);
  }
  return new Response(checked.stream, { status: 200, headers });
}

// --- The request ---

export async function handleImageRequest(request: Request, deps: ProxyDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const response = failure(405, null);
    response.headers.set('allow', 'GET, HEAD');
    return response;
  }
  const address = new URL(request.url);
  const parsed = parseImageProxyPath(address.pathname);
  if (parsed === null || deps.key === undefined || deps.key === '') return failure(404, null);
  const expected = await signatureOf(deps.key, parsed.url);
  if (!sameText(expected, parsed.signature)) return failure(403, null);
  // Signed before a rule changed (a host Klang no longer shows): nothing.
  if (!isBrowserImageUrl(parsed.url)) return failure(404, LASTING_FAILURE_SECONDS);

  const answer = (response: Response) =>
    request.method === 'HEAD' ? withoutBody(response) : response;
  // The same image for everyone, whatever the query or the headers.
  const cacheKey = new Request(`${address.origin}${address.pathname}`, { method: 'GET' });
  const cached = await deps.cache?.match(cacheKey);
  if (cached !== undefined) return answer(cached);

  if (deps.limiter !== undefined && deps.clientIp !== null) {
    const { success } = await deps.limiter.limit({ key: deps.clientIp });
    if (!success) {
      const response = failure(429, null);
      response.headers.set('retry-after', '60');
      return response;
    }
  }

  let response: Response;
  try {
    response = await fromSource(parsed.url, deps);
  } catch (error) {
    const refused = error instanceof Refused ? error : new Refused(502, false);
    response = failure(
      refused.status,
      refused.lasting ? LASTING_FAILURE_SECONDS : PASSING_FAILURE_SECONDS,
    );
  }
  if (deps.cache !== null) {
    const cache = deps.cache;
    // A body cut past the cap makes `put` fail: nothing half is stored.
    deps.waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
  }
  return answer(response);
}

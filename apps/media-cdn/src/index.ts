/**
 * The compatible CDN's Worker (Klang 0.0.27), at `media.klangcdn.com`: the image URLs bot
 * libraries build (`avatarURL()`, `iconURL()`, an emoji's URL) load from here. What it does, in
 * `media.ts`; how it's deployed, in docs/10.
 */
import {
  handleMediaRequest,
  type MediaCache,
  type MediaStorage,
  type RateLimiter,
} from '@klang/bot-api/media-cdn';

import { originStorage } from './origin-storage.js';

/** What the R2 binding offers and this uses (Cloudflare's types would be one more dependency). */
interface R2Bucket {
  get(key: string): Promise<{
    readonly body: ReadableStream<Uint8Array>;
    readonly size: number;
    readonly httpEtag: string;
  } | null>;
}

interface Env {
  /** The public images' bucket, the same one `cdn.klangcdn.com` serves (wrangler.jsonc). */
  readonly MEDIA?: R2Bucket;
  /**
   * Development only (`scripts/dev.mjs`): read the objects from this public base URL (MinIO's
   * bucket, `R2_PUBLIC_BASE_URL`) instead of the binding. Never set in production.
   */
  readonly ORIGIN_BASE_URL?: string;
  /** Cache misses per IP (wrangler.jsonc, `ratelimits`). */
  readonly MISSES?: RateLimiter;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** The bucket through its R2 binding. */
function bucketStorage(bucket: R2Bucket): MediaStorage {
  return {
    async get(key) {
      const object = await bucket.get(key);
      return object === null
        ? null
        : { body: object.body, size: object.size, etag: object.httpEtag };
    },
  };
}

const NO_STORAGE: MediaStorage = {
  get() {
    return Promise.reject(new Error('no bucket bound'));
  },
};

/**
 * Cloudflare's cache of this data centre (the Cache API): `caches.default`, which the WebWorker
 * types don't know.
 */
function defaultCache(): MediaCache {
  return (caches as unknown as { readonly default: MediaCache }).default;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const storage =
      env.ORIGIN_BASE_URL !== undefined && env.ORIGIN_BASE_URL !== ''
        ? originStorage(env.ORIGIN_BASE_URL)
        : env.MEDIA === undefined
          ? NO_STORAGE
          : bucketStorage(env.MEDIA);
    return handleMediaRequest(request, {
      storage,
      cache: defaultCache(),
      waitUntil: (promise) => {
        ctx.waitUntil(promise);
      },
      limiter: env.MISSES,
      clientIp: request.headers.get('cf-connecting-ip'),
    });
  },
};

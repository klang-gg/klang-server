/**
 * The image proxy's Worker (Klang 0.0.25), at `img.klangcdn.com`: the images other sites serve
 * (link previews, embeds of webhooks and bots) reach the app through here, so the source never
 * sees who reads. What it does, in `proxy.ts`; how it's deployed, in docs/10.
 */
import {
  handleImageRequest,
  type ImageCache,
  type RateLimiter,
} from '@klang/shared/image-proxy-handler';

interface Env {
  /** The API's key (`wrangler secret put IMAGE_PROXY_KEY`, docs/10). */
  readonly IMAGE_PROXY_KEY?: string;
  /** Cache misses per IP (wrangler.jsonc, `ratelimits`). */
  readonly MISSES?: RateLimiter;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Cloudflare's cache of this data centre (the Cache API): `caches.default`, which the WebWorker
 * types don't know (Cloudflare's would be one more dependency for one line).
 */
function defaultCache(): ImageCache {
  return (caches as unknown as { readonly default: ImageCache }).default;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleImageRequest(request, {
      key: env.IMAGE_PROXY_KEY,
      fetch: (upstream) => fetch(upstream),
      cache: defaultCache(),
      waitUntil: (promise) => {
        ctx.waitUntil(promise);
      },
      limiter: env.MISSES,
      clientIp: request.headers.get('cf-connecting-ip'),
    });
  },
};

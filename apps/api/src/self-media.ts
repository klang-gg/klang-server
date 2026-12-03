/**
 * The image proxy and the bots' CDN of a self-hosted install (Klang 0.0.30, docs/14).
 *
 * In Klang Cloud they're two Cloudflare Workers: `img.klangcdn.com` (apps/image-proxy, the images
 * of other sites behind link previews and embeds) and `media.klangcdn.com` (apps/media-cdn, the
 * image URLs bot libraries build). A self install has no Cloudflare, so the API serves the same
 * two handlers itself, with the same code (`@klang/shared/image-proxy-handler` and
 * `@klang/bot-api/media-cdn`), under its own address:
 *
 * - `/api/image-proxy/<signature>/<url>`, only with `IMAGE_PROXY_KEY` (and `IMAGE_PROXY_URL`
 *   pointing here, so the API signs addresses to it). The source is fetched with the link
 *   previews' defences (`safeFetchOnce`): Cloudflare's network can't reach anyone's private one,
 *   a machine of one's own can, so every address of every hop is checked.
 * - `/api/media/<path>`: the paths a library builds (`avatars/…`, `icons/…`, `emojis/…`), read
 *   from the bucket with the API's own key. Bot libraries are given `<public URL>/api/media` as
 *   their CDN.
 *
 * No cache in front (the Workers have Cloudflare's): the browser keeps what they answer, as
 * their headers say, and each IP has a cap per minute (`selfImageProxy`, `selfMedia`).
 */
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { handleMediaRequest, type MediaStorage } from '@klang/bot-api/media-cdn';
import { handleImageRequest } from '@klang/shared/image-proxy-handler';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { env } from './env.js';
import { safeFetchOnce } from './link-previews/network.js';
import { BUCKETS, ipSubject, isAllowed } from './rate-limit.js';
import { readObject } from './storage.js';

export const IMAGE_PROXY_PREFIX = '/api/image-proxy';
export const MEDIA_PREFIX = '/api/media';

/** The request as the handlers take it: only the path after the prefix, on a fixed origin. */
function asFetchRequest(request: FastifyRequest, prefix: string): Request {
  const rest = request.url.slice(prefix.length) || '/';
  return new Request(new URL(rest, 'http://self.invalid'), { method: request.method });
}

/** The handler's answer, sent as it is: its status, its headers (over the API's) and its body. */
async function send(reply: FastifyReply, response: Response): Promise<FastifyReply> {
  reply.status(response.status);
  // The API's own `no-store`, CSP and same-site CORP don't fit an image served to the web:
  // the handler's headers replace them.
  for (const [name, value] of response.headers) reply.header(name, value);
  if (response.body === null) return reply.send();
  return reply.send(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>));
}

const bucketStorage: MediaStorage = {
  get: (key) => readObject(key),
};

const noop = (): void => undefined;

export function registerSelfMediaRoutes(app: FastifyInstance): void {
  if (env.IMAGE_PROXY_KEY !== undefined) {
    const key = env.IMAGE_PROXY_KEY;
    app.get(`${IMAGE_PROXY_PREFIX}/*`, async (request, reply) => {
      const response = await handleImageRequest(asFetchRequest(request, IMAGE_PROXY_PREFIX), {
        key,
        fetch: (upstream) => safeFetchOnce(upstream, { allowLocal: env.LINK_PREVIEWS_ALLOW_LOCAL }),
        cache: null,
        waitUntil: noop,
        limiter: {
          limit: async ({ key: ip }) => ({ success: await isAllowed(BUCKETS.selfImageProxy, ip) }),
        },
        clientIp: ipSubject(request),
      });
      return send(reply, response);
    });
  }

  const media = async (request: FastifyRequest, reply: FastifyReply) => {
    const response = await handleMediaRequest(asFetchRequest(request, MEDIA_PREFIX), {
      storage: bucketStorage,
      cache: null,
      waitUntil: noop,
      limiter: {
        limit: async ({ key: ip }) => ({ success: await isAllowed(BUCKETS.selfMedia, ip) }),
      },
      clientIp: ipSubject(request),
    });
    return send(reply, response);
  };
  app.get(`${MEDIA_PREFIX}/*`, media);
  // CORS: libraries in a browser ask before reading (the handler answers it, for any origin).
  app.options(`${MEDIA_PREFIX}/*`, media);
}

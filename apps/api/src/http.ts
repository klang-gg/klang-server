/**
 * Bridge between Fastify and the web standard's `Request`/`Response`, which is what
 * Better Auth speaks.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';

import { env } from './env.js';
import { clientIp } from './ip.js';

/**
 * The header Better Auth reads the IP from (auth.ts, `ipAddressHeaders`). The API always
 * sets it, overwriting whatever the client sends.
 *
 * By default Better Auth took it from `X-Forwarded-For`, and with more than one entry
 * (behind Cloudflare and the hosting platform's proxy there are always two) it keeps none:
 * sessions were stored without an IP and its own rate limits put everyone in the same bucket.
 */
export const REAL_IP_HEADER = 'x-klang-real-ip';

/**
 * What a request is, for the buckets: the pattern of the route it reached (`/api/v1/…`), not
 * the text it came with. Fastify decodes `%xx` before routing, so `/api/%761/users/@me`
 * reached `/api/v1/users/@me` without the global bucket and `/api/%61dmin/v1/…` the panel
 * without its own. A request that reaches no route keeps its raw path: it ends in a 404.
 */
export function routePath(request: FastifyRequest): string {
  return request.routeOptions.url ?? request.url.split('?')[0] ?? '';
}

export function toWebHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();

  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.append(name, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
  }
  headers.set(REAL_IP_HEADER, clientIp(request));

  return headers;
}

export function toWebRequest(request: FastifyRequest): Request {
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';

  return new Request(new URL(request.url, env.BETTER_AUTH_URL), {
    method: request.method,
    headers: toWebHeaders(request),
    ...(hasBody && request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
  });
}

/**
 * Copies a web `Response` onto Fastify's reply, without the headers in `omit` (in lower case).
 */
export async function sendWebResponse(
  response: Response,
  reply: FastifyReply,
  omit: ReadonlySet<string> = new Set(),
): Promise<void> {
  reply.status(response.status);

  response.headers.forEach((value, name) => {
    // `set-cookie` is copied separately: it can come repeated and forEach would flatten it into one.
    const lower = name.toLowerCase();
    if (lower !== 'set-cookie' && !omit.has(lower)) reply.header(name, value);
  });

  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) reply.header('set-cookie', cookies);

  await reply.send(response.body === null ? null : await response.text());
}

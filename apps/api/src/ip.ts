/**
 * Which IP a request comes from (docs/09, client IP).
 *
 * `request.ip` already accounts for the trusted proxies right in front
 * (`TRUST_PROXY_HOPS`, the hosting platform's; server.ts): it's whoever talked to that proxy. With
 * `BEHIND_CLOUDFLARE`, if that one is Cloudflare, the client's IP is its
 * `CF-Connecting-IP`; otherwise the header is ignored (packages/shared/src/real-ip.ts).
 *
 * It's the IP for the admin panel's audit, and the one Better Auth stores in each session and
 * uses in its own limits (http.ts). The per-IP rate limits spend `ipSubject`'s bucket.
 */
import { ipBucketKey } from '@klang/shared';
import { ipBehindCloudflare } from '@klang/shared/server-only';
import type { FastifyRequest } from 'fastify';

import { env } from './env.js';

export function clientIp(request: FastifyRequest): string {
  const header = request.headers['cf-connecting-ip'];
  return ipBehindCloudflare(
    request.ip,
    typeof header === 'string' ? header : undefined,
    env.BEHIND_CLOUDFLARE,
  );
}

/**
 * The subject of every per-IP bucket: an IPv6 by its /64, as the gateway's connections (docs/09,
 * the 0.0.22 review: before, a new address inside one's own /64 was a fresh bucket each time).
 */
export function ipSubject(request: FastifyRequest): string {
  return ipBucketKey(clientIp(request));
}

/**
 * The real IP of the caller when there's Cloudflare in front (docs/09, client IP).
 *
 * The path in production is client → Cloudflare → the hosting platform's proxy → process.
 * Counting hops (`TRUST_PROXY_HOPS`, the platform's) tells **who talked to the platform**: if
 * it's a
 * Cloudflare IP, the client's is the one Cloudflare puts in `CF-Connecting-IP`; if not,
 * someone reached the platform without going through Cloudflare, and their IP is that one,
 * whatever their `CF-Connecting-IP` says (anyone can write the header; nobody can fake the
 * IP they connect from).
 *
 * The ranges are fixed in the code, not downloaded on startup: they change very rarely
 * (Cloudflare gives notice), and downloading them would make every startup depend on an
 * outside request. If they change, the list and its date are updated (a test warns if it
 * goes over a year without being reviewed).
 *
 * Server only (uses `node:net`): published in `@klang/shared/server-only`.
 */
import { BlockList, isIP } from 'node:net';

import { clientIp } from './rate-limit.js';

/** https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6. */
export const CLOUDFLARE_RANGES = {
  reviewedAt: '2026-10-10',
  v4: [
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
  ],
  v6: [
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
  ],
} as const;

const cloudflareBlocks = new BlockList();
for (const range of CLOUDFLARE_RANGES.v4) {
  const [network = '', bits = ''] = range.split('/');
  cloudflareBlocks.addSubnet(network, Number(bits), 'ipv4');
}
for (const range of CLOUDFLARE_RANGES.v6) {
  const [network = '', bits = ''] = range.split('/');
  cloudflareBlocks.addSubnet(network, Number(bits), 'ipv6');
}

/**
 * Whether the IP belongs to Cloudflare. Accepts IPv4, IPv6 and IPv4 written as IPv6
 * (`::ffff:104.16.0.1`, which is how a dual-stack socket sees them). What isn't an IP
 * isn't Cloudflare's.
 */
export function isCloudflareIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return cloudflareBlocks.check(ip, 'ipv4');
  if (version === 6) return cloudflareBlocks.check(ip, 'ipv6');
  return false;
}

export interface RequestOrigin {
  /** `X-Forwarded-For`, as it arrives (or undefined). */
  forwardedFor: string | undefined;
  /** The socket's address. */
  remote: string;
  /** `CF-Connecting-IP`, as it arrives (or undefined). */
  cfConnectingIp: string | undefined;
}

export interface ProxyTrust {
  /** Trusted proxies **behind** Cloudflare (the hosting platform's: 1). */
  hops: number;
  /** `BEHIND_CLOUDFLARE`: whether `CF-Connecting-IP` is looked at. */
  behindCloudflare: boolean;
}

/**
 * Given who talked to the last trusted proxy (`previous`), the client's IP: the one in
 * `CF-Connecting-IP` only if `previous` is Cloudflare's and the header is an IP.
 */
export function ipBehindCloudflare(
  previous: string,
  cfConnectingIp: string | undefined,
  behindCloudflare: boolean,
): string {
  if (!behindCloudflare || !isCloudflareIp(previous)) return previous;
  const client = cfConnectingIp?.trim() ?? '';
  return isIP(client) === 0 ? previous : client;
}

/** The client's IP from the headers and the socket (what the gateway uses). */
export function realIp(origin: RequestOrigin, trust: ProxyTrust): string {
  const previous = clientIp(origin.forwardedFor, origin.remote, trust.hops);
  return ipBehindCloudflare(previous, origin.cfConnectingIp, trust.behindCloudflare);
}

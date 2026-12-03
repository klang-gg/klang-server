/**
 * Which IP addresses can be requested from the server (docs/09, link previews).
 *
 * A preview is a request the server makes to a URL anyone writes. Without this, "look at
 * http://169.254.169.254/latest/meta-data/" would read the server's cloud credentials, and
 * "http://10.0.0.5:6379" would let them talk to whatever is on the internal network (SSRF).
 * So only **public** addresses are requested: the name is resolved, each address is checked
 * and the connection goes to the already checked one.
 *
 * The list is of bytes and prefixes, without `net.BlockList`, so it can be read whole here
 * and to handle by hand the IPv6 ones carrying an IPv4 inside (`::ffff:127.0.0.1`).
 *
 * The reason texts stay in Spanish: they go into `FetchFailure` messages that network.test.ts
 * matches (see network.ts).
 */
import { isIPv4, isIPv6 } from 'node:net';

type Bytes = readonly number[];

/** An IPv4 in its four bytes, or null if it isn't one. */
function ipv4Bytes(ip: string): Bytes | null {
  if (!isIPv4(ip)) return null;
  return ip.split('.').map(Number);
}

/**
 * An IPv6 in its sixteen bytes, with `::` and with an IPv4 at the end (`::ffff:1.2.3.4`).
 * Null if it isn't one.
 */
function ipv6Bytes(text: string): Bytes | null {
  // Without the zone (`fe80::1%eth0`): it doesn't change what kind of address it is.
  const ip = text.split('%')[0] ?? '';
  if (!isIPv6(ip)) return null;

  let groups = ip;
  const tail: number[] = [];
  const ipv4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (ipv4?.[1] !== undefined) {
    const four = ipv4Bytes(ipv4[1]);
    if (!four) return null;
    tail.push(...four);
    groups = ip.slice(0, -ipv4[1].length);
    // `::ffff:` leaves a dangling `:`, and `::` stays as it is.
    if (groups.endsWith(':') && !groups.endsWith('::')) groups = groups.slice(0, -1);
  }

  const [left = '', right] = groups.split('::');
  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16));
  const front = parse(left);
  const back = right === undefined ? [] : parse(right);
  const gaps = 8 - tail.length / 2 - front.length - back.length;
  if (gaps < 0 || (right === undefined && gaps !== 0)) return null;

  const words = [...front, ...Array<number>(gaps).fill(0), ...back];
  const bytes = words.flatMap((word) => [(word >> 8) & 0xff, word & 0xff]);
  return [...bytes, ...tail];
}

/** Whether `bytes` starts with the `network` prefix of `bits` bits. */
function within(bytes: Bytes, network: Bytes, bits: number): boolean {
  for (let bit = 0; bit < bits; bit++) {
    const mask = 0x80 >> (bit % 8);
    if (((bytes[bit >> 3] ?? 0) & mask) !== ((network[bit >> 3] ?? 0) & mask)) return false;
  }
  return true;
}

/**
 * IPv4 networks that aren't the Internet. The cloud metadata one (169.254.169.254) falls in
 * link-local; Alibaba's (100.100.100.200), in CGNAT; Oracle's (192.0.0.192), in the IETF
 * protocol assignments.
 */
const CLOSED_IPV4: readonly (readonly [Bytes, number, string])[] = [
  [[0, 0, 0, 0], 8, '«this network»'],
  [[10, 0, 0, 0], 8, 'private'],
  [[100, 64, 0, 0], 10, 'CGNAT'],
  [[127, 0, 0, 0], 8, 'loopback'],
  [[169, 254, 0, 0], 16, 'link-local and cloud metadata'],
  [[172, 16, 0, 0], 12, 'private'],
  [[192, 0, 0, 0], 24, 'IETF protocol assignments'],
  [[192, 0, 2, 0], 24, 'documentation'],
  [[192, 88, 99, 0], 24, '6to4 relay'],
  [[192, 168, 0, 0], 16, 'private'],
  [[198, 18, 0, 0], 15, 'benchmarking'],
  [[198, 51, 100, 0], 24, 'documentation'],
  [[203, 0, 113, 0], 24, 'documentation'],
  [[224, 0, 0, 0], 4, 'multicast'],
  [[240, 0, 0, 0], 4, 'reserved and broadcast'],
];

/**
 * IPv6: only global unicast (2000::/3) and, within it, nothing that carries an IPv4 inside
 * or isn't really the Internet. Those carrying an IPv4 (mapped, NAT64, 6to4, Teredo) would
 * serve to sneak `127.0.0.1` in through the back door.
 */
const GLOBAL_IPV6: readonly [Bytes, number] = [[0x20], 3];
const CLOSED_IPV6_WITHIN_GLOBAL: readonly (readonly [Bytes, number])[] = [
  [[0x20, 0x01, 0x00, 0x00], 23], // IETF protocol assignments, Teredo (2001::/32) included
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x20, 0x02], 16], // 6to4
  [[0x3f, 0xff], 20], // documentation (the new one)
];

export type RejectionReason = string;

/** Why this IP can't be requested, or null if it's public and it can. */
export function ipRejectionReason(ip: string): RejectionReason | null {
  const v4 = ipv4Bytes(ip);
  if (v4) {
    const closed = CLOSED_IPV4.find(([network, bits]) => within(v4, network, bits));
    return closed ? `IPv4 ${closed[2]}` : null;
  }

  const v6 = ipv6Bytes(ip);
  if (!v6) return 'not an IP address';

  // Mapped (::ffff:a.b.c.d): it's worth what the IPv4 inside is worth.
  if (within(v6, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) {
    return ipRejectionReason(v6.slice(12).join('.'));
  }
  if (!within(v6, ...GLOBAL_IPV6)) return 'IPv6 that is not on the Internet';
  if (CLOSED_IPV6_WITHIN_GLOBAL.some(([network, bits]) => within(v6, network, bits))) {
    return 'reserved IPv6';
  }
  return null;
}

/** The machine itself: the only thing opened with `LINK_PREVIEWS_ALLOW_LOCAL` (tests). */
export function isLoopback(ip: string): boolean {
  const v4 = ipv4Bytes(ip);
  if (v4) return v4[0] === 127;
  const v6 = ipv6Bytes(ip);
  if (!v6) return false;
  if (within(v6, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96)) return v6[12] === 127;
  return v6.every((byte, index) => byte === (index === 15 ? 1 : 0));
}

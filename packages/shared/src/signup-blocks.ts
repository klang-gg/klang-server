/**
 * Coming back with another account (docs/02, signup_blocks; docs/09, ban
 * evasion): when someone is banned or suspended, for a while no accounts are created from
 * their devices, and the new accounts from their IPs are flagged for the staff to review
 * (Klang 0.0.26: an IP alone no longer refuses, because of CGNAT). The pure part, shared by the
 * web (the device mark), the panel (the lists) and the API (sign-up and the sanction).
 */
import { z } from 'zod';

import type { DecisionType, ReasonCode } from './platform-decisions.js';
import type { AdminPerson, AdminUserRow, SanctionType } from './platform-moderation.js';
import { snowflakeSchema } from './user.js';

/**
 * Header the device mark travels in (sign-up, sign-in and the gateway ticket).
 */
export const DEVICE_HEADER = 'x-klang-device';

/** How long a signup block lasts at most: a ban, the whole of it; a suspension, as long as it lasts. */
export const SIGNUP_BLOCK_DAYS = 30;
const DAY_MS = 86_400_000;

/**
 * The code Better Auth answers a blocked sign-up with (in its body, like the beta ones).
 * It's the name of `ErrorCode.SIGNUP_BLOCKED` (2070), which gives the text.
 */
export const SIGNUP_BLOCKED_ERROR = 'SIGNUP_BLOCKED';

export const SIGNUP_BLOCK_KINDS = ['ip', 'device'] as const;
export type SignupBlockKind = (typeof SIGNUP_BLOCK_KINDS)[number];

// --- Shared IPs (Klang 0.0.26) ---

/**
 * When an IP counts as shared, so a sanction doesn't flag the new accounts from it (docs/09,
 * coming back with another account): at least this many **other devices** signed in from it in the last
 * `SHARED_IP_WINDOW_DAYS`, not counting the sanctioned person's own devices (their other accounts
 * usually share one, and those keep being flagged). A home has one or two devices besides the
 * sanctioned person's; a mobile carrier's CGNAT IP or a university's, dozens.
 */
export const SHARED_IP_MIN_OTHER_DEVICES = 3;
export const SHARED_IP_WINDOW_DAYS = 30;

/**
 * Whether an IP with this many other devices counts as shared. The API passes its
 * `SIGNUP_SHARED_IP_MIN_DEVICES` (env.ts), whose default is this file's value.
 */
export function isSharedIp(
  otherDevices: number,
  minOtherDevices: number = SHARED_IP_MIN_OTHER_DEVICES,
): boolean {
  return otherDevices >= minOtherDevices;
}

/**
 * The IP of a block as Better Auth keeps it in `sessions.ip_address` (auth.ts, `ipv6Subnet: 64`):
 * an IPv4 as is; an IPv6 /64 (`2001:db8:0:1::/64`), its eight groups padded to four digits with
 * the last four at zero (`2001:0db8:0000:0001:0000:0000:0000:0000`). Null if it isn't one of the
 * two. For reading the sessions of an existing block (the CLI that reviews them).
 */
export function sessionIpOfBlockValue(value: string): string | null {
  if (!value.endsWith('::/64')) return ipBlockValue(value) === value ? value : null;
  const groups = value.slice(0, -'::/64'.length).split(':');
  if (groups.length !== 4 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return [...groups.map((g) => g.padStart(4, '0')), '0000', '0000', '0000', '0000'].join(':');
}

// --- Rejected sign-ups and flagged accounts (Klang 0.0.26) ---

/**
 * How long a rejected sign-up is kept (docs/02, `signup_attempts`): to answer whoever writes to
 * the contact address.
 */
export const SIGNUP_ATTEMPT_DAYS = 30;
/**
 * How long a flag is kept (docs/02, `signup_flags`): a reviewed one, 30 days after the review;
 * one nobody reviewed, 90 days after the sign-up (the block behind it lasted 30 at most).
 */
export const SIGNUP_FLAG_CLEARED_DAYS = 30;
export const SIGNUP_FLAG_PENDING_DAYS = 90;

/**
 * What the staff typed in the attempts search: an IP (grouped like the stored one: an IPv6 by
 * its /64) or an email (in lower case, as it's stored). Null for anything else.
 */
export function signupAttemptSearch(
  text: string,
):
  | { readonly by: 'ip'; readonly value: string }
  | { readonly by: 'email'; readonly value: string }
  | null {
  const q = text.trim();
  if (q === '') return null;
  if (q.includes('@')) return { by: 'email', value: q.toLowerCase() };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(q) || (q.includes(':') && /^[0-9a-fA-F:.%/]+$/.test(q))) {
    // `2001:db8::/64`, as the panel shows a block, is searched by its /64 too.
    const bare = q.endsWith('/64') ? q.slice(0, -3) : q;
    return { by: 'ip', value: ipBucketKey(bare) };
  }
  return null;
}

// --- The device mark ---

/** 16 bytes (128 bits) in base64url without padding: 22 characters. */
export const DEVICE_ID_BYTES = 16;
/**
 * 21 free characters and the last one with only its two high bits (the 128 bits don't fill
 * the 22nd character): `A`, `Q`, `g` or `w`. That way a mark has only one way to be written.
 */
const DEVICE_ID_SHAPE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Whether it's a well-formed device mark. Anything that isn't is ignored, without an error. */
export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_SHAPE.test(value);
}

/** The mark from 16 random bytes (`crypto.getRandomValues`). */
export function deviceIdFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== DEVICE_ID_BYTES) {
    throw new RangeError(`It takes ${String(DEVICE_ID_BYTES)} bytes.`);
  }
  let bits = 0;
  let acc = 0;
  let text = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      text += BASE64URL.charAt((acc >> bits) & 63);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) text += BASE64URL.charAt((acc << (6 - bits)) & 63);
  return text;
}

/** How it's shown in the panel: just enough to tell it apart (`Xk3p9Q…`). */
export function abbreviateDeviceId(value: string): string {
  return `${value.slice(0, 6)}…`;
}

// --- The IP ---

function ipv4Octets(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/** The eight 16-bit groups of an IPv6 (with `::` and an IPv4 at the end), or null. */
function ipv6Groups(text: string): number[] | null {
  let s = text.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;

  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Octets(s.slice(lastColon + 1));
    if (v4 === null) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    tail = [(a << 8) | b, (c << 8) | d];
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (part: string | undefined): number[] | null => {
    if (part === undefined || part === '') return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const head = parseHalf(halves[0]);
  const rest = parseHalf(halves[1]);
  if (head === null || rest === null) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 2) {
    if (known > 7) return null;
    return [...head, ...Array<number>(8 - known).fill(0), ...rest, ...tail];
  }
  return known === 8 ? [...head, ...tail] : null;
}

/** Loopback, private (RFC 1918), CGNAT (100.64/10), link-local and 0/8. */
function isNeverBlockedIpv4([a = 0, b = 0]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * What's stored (and looked up) of an IP in a signup block: an IPv4, as is; an IPv6, its /64
 * prefix (what a home or a phone usually has: inside it, changing address is free), as its
 * first four groups (`2001:db8:0:1::/64`). An IPv4 inside an IPv6 (`::ffff:203.0.113.9`)
 * counts as IPv4.
 *
 * Null if it isn't an IP or if it's never blocked: loopback, private, CGNAT, link-local and
 * IPv6 unique local. They don't identify anyone and, with the proxy chain misconfigured, the
 * proxy's would close sign-ups to everyone.
 */
/**
 * Whose bucket a request or a connection spends when it goes by IP (the API's per-IP buckets
 * and the gateway's connections): an IPv4 as is, an IPv6 by its /64, as `ipBlockValue` groups
 * it. A home or a phone gets a whole /64 and changing address inside it is free: by the full
 * address, each attempt would come from a new IP (docs/09, the 0.0.22 review). Whatever it
 * doesn't group (loopback, private, not an IP) counts as written. The audit and the sessions
 * keep the full address: this is only the bucket's subject.
 */
export function ipBucketKey(ip: string): string {
  return ipBlockValue(ip) ?? ip;
}

export function ipBlockValue(ip: string | null | undefined): string | null {
  if (ip == null) return null;
  const text = ip.trim();
  const v4 = ipv4Octets(text);
  if (v4 !== null) return isNeverBlockedIpv4(v4) ? null : v4.join('.');

  const groups = ipv6Groups(text);
  if (groups === null) return null;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  // IPv4 inside IPv6 (::ffff:a.b.c.d): it's an IPv4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipBlockValue(
      `${String(g6 >> 8)}.${String(g6 & 255)}.${String(g7 >> 8)}.${String(g7 & 255)}`,
    );
  }
  // :: and ::1, unique local (fc00::/7) and link-local (fe80::/10).
  if (groups.slice(0, 7).every((g) => g === 0) && g7 <= 1) return null;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80) return null;
  return `${[g0, g1, g2, g3].map((g) => g.toString(16)).join(':')}::/64`;
}

// --- The expiry ---

/**
 * Until when a sanction blocks sign-ups, counting from `now`: a ban, 30 days; a suspension,
 * what's left of it, with a maximum of 30 days. Anything else (and a suspension already
 * served) blocks nothing: null.
 */
export function signupBlockExpiry(
  sanction: { readonly type: SanctionType | DecisionType; readonly expiresAt: Date | null },
  now = new Date(),
): Date | null {
  const cap = new Date(now.getTime() + SIGNUP_BLOCK_DAYS * DAY_MS);
  if (sanction.type === 'ban') return cap;
  if (sanction.type !== 'suspension' || sanction.expiresAt === null) return null;
  if (sanction.expiresAt <= now) return null;
  return sanction.expiresAt < cap ? sanction.expiresAt : cap;
}

// --- The panel ---

export const liftSignupBlockSchema = z.object({ reason: z.string().trim().min(3).max(1000) });

/** A signup block, as the staff sees it in the file of whoever was sanctioned. */
export interface AdminSignupBlock {
  readonly id: string;
  readonly kind: SignupBlockKind;
  /** The full IP (or its /64); the device, abbreviated (`abbreviateDeviceId`). */
  readonly value: string;
  readonly sanctionId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly liftedAt: string | null;
  readonly liftedBy: AdminPerson | null;
  /**
   * Neither expired nor lifted: right now a device prevents creating accounts, and an IP that
   * isn't shared flags them (0.0.26).
   */
  readonly active: boolean;
  /**
   * 0.0.26: an IP that counted as shared when it was recorded (`isSharedIp`): it flags nothing.
   * Always false for a device and for the blocks recorded before 0.0.26.
   */
  readonly shared?: boolean;
  /** 0.0.26: how many other devices used that IP in the 30 days before; null for a device. */
  readonly otherDevices?: number | null;
}

/** The sanction behind a flag or a rejected sign-up, as the panel names it. */
export interface AdminSignupSanction {
  readonly id: string;
  readonly type: DecisionType;
  readonly reasonCode: ReasonCode | null;
  /** Whoever was sanctioned (their page has the decision), or null if the row is gone. */
  readonly user: AdminPerson | null;
}

/**
 * A new account created from the IP of someone sanctioned (docs/02, `signup_flags`): it was
 * created, and the staff reviews it. On its page and in the users list.
 */
export interface AdminSignupFlag {
  readonly id: string;
  /** The block that matched: its IP (or /64), as the staff sees it. */
  readonly blockId: string;
  readonly value: string;
  /** Null only if the sanction were gone (they never are deleted). */
  readonly sanction: AdminSignupSanction | null;
  readonly createdAt: string;
  readonly clearedAt: string | null;
  readonly clearedBy: AdminPerson | null;
}

/** A row of the flagged accounts' list: the new account and its flag. */
export interface AdminSignupFlagRow extends AdminUserRow {
  readonly flag: AdminSignupFlag;
}

export const SIGNUP_FLAG_STATUSES = ['pending', 'cleared'] as const;
export type SignupFlagStatus = (typeof SIGNUP_FLAG_STATUSES)[number];

export const signupFlagsQuerySchema = z.object({
  status: z.enum(SIGNUP_FLAG_STATUSES).default('pending'),
  before: snowflakeSchema.optional(),
});

export const clearSignupFlagSchema = z.object({ reason: z.string().trim().min(3).max(1000) });

/**
 * A sign-up the API refused (docs/02, `signup_attempts`): its device had a block. For answering
 * whoever writes to the contact address; kept 30 days.
 */
export interface AdminSignupAttempt {
  readonly id: string;
  readonly createdAt: string;
  /** Null for an anonymous one (it has no email). */
  readonly email: string | null;
  /** IPv4 as is, an IPv6 by its /64, or null. */
  readonly ip: string | null;
  /** Abbreviated (`abbreviateDeviceId`). */
  readonly device: string | null;
  readonly kind: SignupBlockKind;
  readonly blockId: string;
  readonly sanction: AdminSignupSanction | null;
}

export const signupAttemptsQuerySchema = z.object({
  q: z.string().trim().min(1).max(320),
  before: snowflakeSchema.optional(),
});

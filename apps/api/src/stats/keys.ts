/**
 * Where the statistics are counted in Valkey (docs/02, stats): a hash per server
 * and day, with a field per series, channel and user; and another per server and hour,
 * with a field per series and channel. Pure functions, so they can be tested without
 * anything running.
 *
 * The buckets are in UTC: the day and the hour come from the instant, never from anyone's
 * time zone.
 */

export const DIRTY_KEY = 'stats:dirty';
export const FLUSHING_KEY = 'stats:dirty:flushing';
const PREFIX = 'stats:';

/** How long a bucket lasts in Valkey: plenty for someone to flush it even if the API goes down for a while. */
export const DAY_TTL_S = 3 * 24 * 3600;
export const HOUR_TTL_S = 2 * 24 * 3600;

function twoDigits(n: number): string {
  return n.toString().padStart(2, '0');
}

/** The instant's `YYYYMMDD`, in UTC. */
export function daySuffix(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCFullYear())}${twoDigits(d.getUTCMonth() + 1)}${twoDigits(d.getUTCDate())}`;
}

/** The instant's `YYYYMMDDHH`, in UTC. */
export function hourSuffix(ms: number): string {
  return `${daySuffix(ms)}${twoDigits(new Date(ms).getUTCHours())}`;
}

export function dayKey(guildId: bigint | string, ms: number): string {
  return `${PREFIX}d:${guildId.toString()}:${daySuffix(ms)}`;
}

export function hourKey(guildId: bigint | string, ms: number): string {
  return `${PREFIX}h:${guildId.toString()}:${hourSuffix(ms)}`;
}

export function dayField(series: number, target: bigint | string, user: bigint | string): string {
  return `${String(series)}:${target.toString()}:${user.toString()}`;
}

export function hourField(series: number, target: bigint | string): string {
  return `${String(series)}:${target.toString()}`;
}

/** The `kind` values (`'day'`, `'hour'`) are asserted by keys.test.ts. */
export type ParsedBucket =
  | { readonly kind: 'day'; readonly guildId: bigint; readonly day: string }
  | { readonly kind: 'hour'; readonly guildId: bigint; readonly hour: Date };

/** Which server and which bucket a key belongs to, or `null` if it isn't ours. */
export function parseKey(key: string): ParsedBucket | null {
  const parts = /^stats:([dh]):(\d{1,20}):(\d{8})(\d{2})?$/.exec(key);
  if (!parts) return null;
  const [, kind, guild, date, hour] = parts;
  if (!guild || !date) return null;
  const day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`))) return null;
  if (kind === 'd' && hour === undefined) return { kind: 'day', guildId: BigInt(guild), day };
  if (kind === 'h' && hour !== undefined) {
    const h = Number(hour);
    if (h > 23) return null;
    return { kind: 'hour', guildId: BigInt(guild), hour: new Date(`${day}T${hour}:00:00Z`) };
  }
  return null;
}

export interface ParsedField {
  readonly series: number;
  readonly target: bigint;
  readonly user: bigint;
}

/** A field of a day hash (`series:target:user`) or of an hour one (`series:target`). */
export function parseField(field: string): ParsedField | null {
  const parts = /^(\d{1,4}):(\d{1,20})(?::(\d{1,20}))?$/.exec(field);
  if (!parts?.[1] || !parts[2]) return null;
  return {
    series: Number(parts[1]),
    target: BigInt(parts[2]),
    user: parts[3] === undefined ? 0n : BigInt(parts[3]),
  };
}

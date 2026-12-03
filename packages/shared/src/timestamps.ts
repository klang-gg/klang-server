/**
 * Timestamps in a message, like Discord's: `<t:1735689600>` or `<t:1735689600:R>` (docs/00,
 * basic markdown). What travels is the Unix instant in seconds; each reader sees it in
 * their own time zone and language, so "at 18:00" means the same moment for everyone.
 *
 * Here only what doesn't depend on who reads: recognising it and its style. Writing the
 * date is the client's job (`apps/web/src/lib/timestamps.ts`), with `Intl`.
 */

/**
 * The styles, with Discord's letters: short and long time, short and long date, date and
 * time (short and with the weekday) and relative ("in 2 hours").
 */
export const TIMESTAMP_STYLES = ['t', 'T', 'd', 'D', 'f', 'F', 'R'] as const;

export type TimestampStyle = (typeof TIMESTAMP_STYLES)[number];

/** Without a style, Discord's: date and time, short (`f`). */
export const DEFAULT_TIMESTAMP_STYLE: TimestampStyle = 'f';

/**
 * The furthest a `Date` reaches, in seconds (±8.64e15 ms). Beyond it there's no date to
 * write: the markup stays as text.
 */
const MAX_SECONDS = 8_640_000_000_000;

/** A timestamp where the text is (`lastIndex`), for the tokenizers. */
export const TIMESTAMP_STICKY = /<t:(-?\d{1,13})(?::([tTdDfFR]))?>/y;

const TIMESTAMP_GLOBAL = /<t:(-?\d{1,13})(?::([tTdDfFR]))?>/g;

export interface Timestamp {
  /** The instant, in seconds since 1970 (UTC), as written. */
  readonly unix: number;
  readonly style: TimestampStyle;
}

function isStyle(value: string | undefined): value is TimestampStyle {
  return (TIMESTAMP_STYLES as readonly (string | undefined)[]).includes(value);
}

/** What a regex match of the two above says, or null if the instant has no date. */
function fromMatch(seconds: string | undefined, style: string | undefined): Timestamp | null {
  const unix = Number(seconds);
  if (!Number.isSafeInteger(unix) || Math.abs(unix) > MAX_SECONDS) return null;
  return { unix, style: isStyle(style) ? style : DEFAULT_TIMESTAMP_STYLE };
}

/**
 * The timestamp that starts at `index` in `text`, with its length, or null if there isn't
 * one (or it's out of range).
 */
export function timestampAt(
  text: string,
  index: number,
): { readonly timestamp: Timestamp; readonly length: number } | null {
  TIMESTAMP_STICKY.lastIndex = index;
  const match = TIMESTAMP_STICKY.exec(text);
  if (!match) return null;
  const timestamp = fromMatch(match[1], match[2]);
  return timestamp ? { timestamp, length: match[0].length } : null;
}

/** The markup of a timestamp: what the composer would send. */
export function timestampMarkup(timestamp: Timestamp): string {
  return `<t:${String(timestamp.unix)}:${timestamp.style}>`;
}

/**
 * The text with each timestamp replaced by what `write` returns: for where a message is read
 * as plain text without going through Markdown (the bell's excerpt). The ones out of range
 * stay as they are.
 */
export function replaceTimestamps(text: string, write: (timestamp: Timestamp) => string): string {
  if (!text.includes('<t:')) return text;
  return text.replaceAll(TIMESTAMP_GLOBAL, (whole, seconds?: string, style?: string) => {
    const timestamp = fromMatch(seconds, style);
    return timestamp ? write(timestamp) : whole;
  });
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How far away an instant is, in the unit you would say it in, with its sign (negative: in the
 * past). Rounded to the nearest, with the thresholds Discord uses (those of moment.js), so the
 * same message reads the same there and here: seconds below 45, minutes below 45, hours below
 * 22, days below 26, months below 320 days and years from there. At 1 day and 23 hours it is
 * "in 2 days", not "in 1 day". It is the R of a message timestamp, which can be in the future.
 * Pure. Here and not in a client so the app and the team panel read a message the same way.
 */
export function relativeTimeSpan(
  target: number,
  now: number,
): { readonly value: number; readonly unit: Intl.RelativeTimeFormatUnit } {
  const difference = target - now;
  const distance = Math.abs(difference);
  const sign = difference < 0 ? -1 : 1;
  // At least 1 from minutes up: 45 seconds are already "1 minute".
  const span = (size: number, least = 1): number =>
    sign * Math.max(least, Math.round(distance / size)) || 0;
  if (distance < 45_000) return { value: span(1000, 0), unit: 'second' };
  if (distance < 45 * MINUTE_MS) return { value: span(MINUTE_MS), unit: 'minute' };
  if (distance < 22 * HOUR_MS) return { value: span(HOUR_MS), unit: 'hour' };
  if (distance < 26 * DAY_MS) return { value: span(DAY_MS), unit: 'day' };
  if (distance < 320 * DAY_MS) return { value: span(30.4375 * DAY_MS), unit: 'month' };
  return { value: span(365.25 * DAY_MS), unit: 'year' };
}

/**
 * `Intl`'s options for each style of a message timestamp, as Discord shows them: `t` 16:20,
 * `T` 16:20:30, `d` 20/04/2021, `D` 20 April 2021, `f` 20 April 2021 at 16:20
 * and `F` with the weekday in front. `R` is relative (`relativeTimeSpan`).
 */
export const TIMESTAMP_FORMATS: Readonly<
  Record<Exclude<TimestampStyle, 'R'>, Intl.DateTimeFormatOptions>
> = {
  t: { timeStyle: 'short' },
  T: { timeStyle: 'medium' },
  d: { day: '2-digit', month: '2-digit', year: 'numeric' },
  D: { dateStyle: 'long' },
  f: { dateStyle: 'long', timeStyle: 'short' },
  F: { dateStyle: 'full', timeStyle: 'short' },
};

const writers = new Map<string, Intl.DateTimeFormat | Intl.RelativeTimeFormat>();

function writer<T extends Intl.DateTimeFormat | Intl.RelativeTimeFormat>(
  key: string,
  create: () => T,
): T {
  let value = writers.get(key) as T | undefined;
  if (!value) {
    value = create();
    writers.set(key, value);
  }
  return value;
}

/**
 * A timestamp written in a language, in this device's zone, as seen at `now` (all in
 * milliseconds): what the app and the team panel show instead of the markup. The `Intl`
 * formatters are created once per language and style.
 */
export function writeTimestamp(
  language: string,
  ms: number,
  style: TimestampStyle,
  now: number,
): string {
  if (style !== 'R') {
    return writer(
      `${language}|${style}`,
      () => new Intl.DateTimeFormat(language, TIMESTAMP_FORMATS[style]),
    ).format(ms);
  }
  const { value, unit } = relativeTimeSpan(ms, now);
  // `Ahora` below a second and, from there, always with its number: `auto` would say
  // `mañana` from 24 to 48 hours ahead, which may be the day after.
  const numeric = value === 0 ? 'auto' : 'always';
  return writer(
    `${language}|R|${numeric}`,
    () => new Intl.RelativeTimeFormat(language, { numeric, style: 'long' }),
  ).format(value, unit);
}

/**
 * Dates, times, numbers, sizes and prices in the active language, always with `Intl`
 * (docs/00, languages). No hard-coded `'es'` and no gluing "MB" to a number by hand.
 *
 * `Intl` formatters are expensive to create and cheap to use: they're cached per language
 * and options. In a component, `useFormatter()`, which also repaints it when the language
 * changes; outside React, `formato()`, with the current language.
 */
import {
  TIMESTAMP_FORMATS,
  formatPrice,
  writeTimestamp,
  type Language,
  type TimestampStyle,
} from '@klang/shared';
import { useTranslation } from 'react-i18next';

import { i18next } from './index.js';

type IntlFormatter =
  | Intl.DateTimeFormat
  | Intl.NumberFormat
  | Intl.Collator
  | Intl.ListFormat
  | Intl.RelativeTimeFormat;

const cache = new Map<string, IntlFormatter>();

function cached<T extends IntlFormatter>(key: string, create: () => T): T {
  let value = cache.get(key) as T | undefined;
  if (!value) {
    value = create();
    cache.set(key, value);
  }
  return value;
}

const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte'] as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long ago something was, in the unit you'd say it in: "now" below a minute, then
 * minutes, hours, days, weeks (from a week) and months (from five weeks). Rounded down:
 * at 23 h it's "23 hours ago", not "1 day ago". Something a bit in the future (a clock
 * running fast) is "now". Pure, for the tests; `Intl` writes the text (`hace`).
 */
export function timeAgoSpan(
  since: number,
  now: number,
): { readonly value: number; readonly unit: Intl.RelativeTimeFormatUnit } {
  const elapsed = Math.max(0, now - since);
  if (elapsed < MINUTE_MS) return { value: 0, unit: 'second' };
  if (elapsed < HOUR_MS) return { value: Math.floor(elapsed / MINUTE_MS), unit: 'minute' };
  if (elapsed < DAY_MS) return { value: Math.floor(elapsed / HOUR_MS), unit: 'hour' };
  if (elapsed < 7 * DAY_MS) return { value: Math.floor(elapsed / DAY_MS), unit: 'day' };
  if (elapsed < 35 * DAY_MS) return { value: Math.floor(elapsed / (7 * DAY_MS)), unit: 'week' };
  return { value: Math.max(1, Math.floor(elapsed / (30 * DAY_MS))), unit: 'month' };
}

/** A duration's units, from largest to smallest, with their seconds. */
const DURATION_UNITS = [
  ['week', 7 * 86_400],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
  ['second', 1],
] as const;

/**
 * A duration in the largest unit that measures it exactly: 300 s are "5 minutes", 3600 s
 * "1 hour", 90 s "90 seconds". Pure, for the tests; `Intl` writes the text (`duration`).
 */
export function durationUnit(seconds: number): {
  readonly value: number;
  readonly unit: (typeof DURATION_UNITS)[number][0];
} {
  const total = Math.max(0, Math.round(seconds));
  for (const [unit, size] of DURATION_UNITS) {
    if (total >= size && total % size === 0) return { value: total / size, unit };
  }
  return { value: total, unit: 'second' };
}

/**
 * What's left of a wait, as a clock reads it: "0:08", "4:59", "1:05:00". From a day on,
 * in days rounding up (`null`: let `duration` say it). Pure.
 */
export function countdownClock(seconds: number): string | null {
  const total = Math.max(0, Math.ceil(seconds));
  if (total >= 86_400) return null;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, '0')}:${rest}`
    : `${String(minutes)}:${rest}`;
}

/**
 * What's left of a long wait, rounded up to the unit you'd say it in: minutes below an
 * hour, hours below a day and days from there on. To say "in 7 minutes" or "in
 * 3 days" in a sentence that doesn't repaint (an error).
 * Pure: returns the already rounded seconds, which `duration` puts into words.
 */
export function roundedWait(seconds: number): number {
  const total = Math.max(1, Math.ceil(seconds));
  if (total < 3_600) return Math.ceil(total / 60) * 60;
  if (total < 86_400) return Math.ceil(total / 3_600) * 3_600;
  return Math.ceil(total / 86_400) * 86_400;
}

export interface Formatter {
  readonly language: Language;
  /** A date (or date and time) with `Intl.DateTimeFormat`'s options. */
  date: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string;
  /** The time of day, "14:05" or "2:05 PM" depending on the language. */
  time: (value: Date | string | number) => string;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
  /** A file size: "25 MB", "1,5 GB", "25 Mo" in French. */
  fileSize: (bytes: number) => string;
  /**
   * Cents of a currency (the reference one, `CURRENCY`, if none is given), as `Intl` writes
   * them: "$4.99", "4,99 US$", "4,99 €".
   */
  price: (cents: number, currency?: string) => string;
  /** "3 hours ago", "yesterday", "2 days ago": how long ago `value` was, seen from `now`. */
  timeAgo: (value: Date | string | number, now: number) => string;
  /**
   * A message timestamp (`<t:…:style>`, in milliseconds) in this language and the reader's
   * zone: "16:20", "April 20, 2021", "in 2 hours" (`R`, seen from `now`).
   */
  timestamp: (ms: number, style: TimestampStyle, now: number) => string;
  /** The same instant, whole: "Tuesday, April 20, 2021 at 16:20" (its tooltip). */
  fullTimestamp: (ms: number) => string;
  /** "5 minutes", "1 hour", "1 week": a duration in its largest whole unit. */
  duration: (seconds: number, style?: 'long' | 'short') => string;
  /** What's left of a wait: "0:08", "1:05:00" or, from a day on, "2 days" (rounded up). */
  countdown: (seconds: number) => string;
  /** What's left, in words and rounded up: "7 minutes", "2 hours", "3 days". */
  timeLeft: (seconds: number) => string;
  /** "Ana, Luis, and Marta" (`conjunction`) or "Ana, Luis, or Marta" (`disjunction`). */
  list: (items: readonly string[], type?: 'conjunction' | 'disjunction') => string;
  /** To sort names the way they're sorted in that language. */
  compare: (a: string, b: string) => number;
}

/**
 * One per language, and always the same one: that way `useFormatter()` returns a stable
 * object and it can be passed to memoized rows or used as a dependency without redoing
 * anything on each render.
 */
const formatters = new Map<Language, Formatter>();

export function formatterFor(language: Language): Formatter {
  let existing = formatters.get(language);
  if (!existing) {
    existing = createFormatter(language);
    formatters.set(language, existing);
  }
  return existing;
}

function createFormatter(language: Language): Formatter {
  const dateFormat = (options: Intl.DateTimeFormatOptions) =>
    cached(
      `f|${language}|${JSON.stringify(options)}`,
      () => new Intl.DateTimeFormat(language, options),
    );
  // The time goes on every row of the conversation: its formatter is kept separately,
  // without going through each call's JSON key.
  let timeFormat: Intl.DateTimeFormat | null = null;
  const numberFormat = (options: Intl.NumberFormatOptions) =>
    cached(
      `n|${language}|${JSON.stringify(options)}`,
      () => new Intl.NumberFormat(language, options),
    );
  return {
    language,
    date: (value, options = { dateStyle: 'medium' }) => dateFormat(options).format(new Date(value)),
    time: (value) => {
      timeFormat ??= dateFormat({ hour: '2-digit', minute: '2-digit' });
      return timeFormat.format(new Date(value));
    },
    number: (value, options = {}) => numberFormat(options).format(value),
    fileSize: (bytes) => {
      let value = Math.max(0, bytes);
      let unit = 0;
      while (value >= 1024 && unit < UNITS.length - 1) {
        value /= 1024;
        unit++;
      }
      return numberFormat({
        style: 'unit',
        unit: UNITS[unit] ?? 'byte',
        unitDisplay: 'short',
        maximumFractionDigits: value < 10 && unit > 0 ? 1 : 0,
      }).format(value);
    },
    price: (cents, currency) => formatPrice(cents, language, currency),
    timeAgo: (value, now) => {
      const { value: amount, unit } = timeAgoSpan(new Date(value).getTime(), now);
      return cached(
        `r|${language}`,
        () => new Intl.RelativeTimeFormat(language, { numeric: 'auto', style: 'long' }),
      ).format(-amount, unit);
    },
    // The same writing as the team panel's (@klang/shared): a message reads alike in both.
    timestamp: (ms, style, now) => writeTimestamp(language, ms, style, now),
    fullTimestamp: (ms) => dateFormat(TIMESTAMP_FORMATS.F).format(ms),
    duration: (seconds, style = 'long') => {
      const { value, unit } = durationUnit(seconds);
      return numberFormat({ style: 'unit', unit, unitDisplay: style }).format(value);
    },
    timeLeft: (seconds) => {
      const { value, unit } = durationUnit(roundedWait(seconds));
      return numberFormat({ style: 'unit', unit, unitDisplay: 'long' }).format(value);
    },
    countdown: (seconds) =>
      countdownClock(seconds) ??
      numberFormat({ style: 'unit', unit: 'day', unitDisplay: 'long' }).format(
        Math.ceil(seconds / 86_400),
      ),
    list: (items, type = 'conjunction') =>
      cached(
        `l|${language}|${type}`,
        () => new Intl.ListFormat(language, { type, style: 'long' }),
      ).format(items),
    compare: (a, b) =>
      cached(`c|${language}`, () => new Intl.Collator(language, { sensitivity: 'base' })).compare(
        a,
        b,
      ),
  };
}

/** Outside React: in the language right now. */
export function formatter(): Formatter {
  return formatterFor((i18next.resolvedLanguage ?? i18next.language) as Language);
}

/** In a component: repaints when the language changes. */
export function useFormatter(): Formatter {
  const { i18n } = useTranslation();
  return formatterFor((i18n.resolvedLanguage ?? i18n.language) as Language);
}

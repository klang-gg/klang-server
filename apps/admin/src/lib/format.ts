/**
 * Dates and figures as they read in the panel, always with `Intl` and in the panel's active
 * language (i18n/index.ts). They read the language when they're called: the components that
 * use them translate texts too (`useTranslation`), so they repaint when it changes.
 */
import { TIMESTAMP_FORMATS, formatPrice, writeTimestamp, type TimestampStyle } from '@klang/shared';

import { activeLanguage, translate } from '../i18n/index.js';

type IntlFormatter = Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat;

const cache = new Map<string, IntlFormatter>();

/** `Intl` formatters are expensive to create and cheap to use: one per language and options. */
function cached<T extends IntlFormatter>(key: string, create: (language: string) => T): T {
  const language = activeLanguage();
  const full = `${language}|${key}`;
  let value = cache.get(full) as T | undefined;
  if (!value) {
    value = create(language);
    cache.set(full, value);
  }
  return value;
}

/**
 * A message timestamp (`<t:…:R>`, docs/00, basic markdown) as the app writes it, with the
 * same styles and rounding (`writeTimestamp`, @klang/shared), in this computer's zone.
 */
export function formatTimestamp(ms: number, style: TimestampStyle, now: number): string {
  return writeTimestamp(activeLanguage(), ms, style, now);
}

/** The whole date of a timestamp, with the weekday: what it says on hover. */
export function formatTimestampFull(ms: number): string {
  return cached('F', (l) => new Intl.DateTimeFormat(l, TIMESTAMP_FORMATS.F)).format(ms);
}

/** A date and time; `null` is a dash. */
export function formatDate(iso: string | null): string {
  if (iso === null) return '—';
  return cached(
    'date',
    (l) => new Intl.DateTimeFormat(l, { dateStyle: 'medium', timeStyle: 'short' }),
  ).format(new Date(iso));
}

export function formatNumber(n: number, options?: Intl.NumberFormatOptions): string {
  return cached(
    `n${JSON.stringify(options ?? {})}`,
    (l) => new Intl.NumberFormat(l, options),
  ).format(n);
}

/** An amount to type over (a refund's), with two decimals and no grouping: "4.99", "4,99". */
export function activeLanguageNumber(value: number): string {
  return formatNumber(value, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: false,
  });
}

/** A share (0.25), as that language writes a percentage: "25 %", "25%". */
export function formatPercent(share: number): string {
  return formatNumber(share, { style: 'percent', maximumFractionDigits: 1 });
}

/** A date without time, for what's glanced at in a row: "Oct 12", "12 oct". */
export function formatDay(iso: string): string {
  return cached('day', (l) => new Intl.DateTimeFormat(l, { day: 'numeric', month: 'short' }))
    .format(new Date(iso))
    .replace('.', '');
}

/**
 * An amount in the currency it was charged in (euros or dollars since 0.0.29; `CURRENCY` if
 * it isn't said). It's never converted.
 */
export function formatAmount(cents: number, currency?: string): string {
  return formatPrice(cents, activeLanguage(), currency);
}

/**
 * What's left of something that expires: "23 h left", "1 min left". It's rounded up: with 22
 * and a half hours, 23 are left.
 */
export function timeLeft(iso: string): string {
  const minutes = Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 60_000));
  if (minutes >= 60) return translate('common:time.hoursLeft', { count: Math.ceil(minutes / 60) });
  return translate('common:time.minutesLeft', { count: minutes });
}

/** "5 minutes ago", "3 days ago"; below a minute, "just now". */
export function timeAgo(iso: string): string {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  for (const [unit, s] of units) {
    if (Math.abs(seconds) >= s) {
      return cached('relative', (l) => new Intl.RelativeTimeFormat(l, { numeric: 'auto' })).format(
        Math.round(seconds / s),
        unit,
      );
    }
  }
  return translate('common:time.justNow');
}

/** "Ana and Beto", "Ana, Beto and Carla", as that language joins them. */
export function formatList(items: readonly string[]): string {
  const language = activeLanguage();
  return new Intl.ListFormat(language, { type: 'conjunction' }).format(items);
}

/** "12 s", "3 min 5 s": how long something took, with the language's short units. */
export function formatDuration(from: string, to: string): string {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  const unit = (value: number, name: 'second' | 'minute'): string =>
    formatNumber(value, { style: 'unit', unit: name, unitDisplay: 'short' });
  if (seconds < 60) return unit(seconds, 'second');
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0
    ? unit(minutes, 'minute')
    : `${unit(minutes, 'minute')} ${unit(rest, 'second')}`;
}

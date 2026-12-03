import { describe, expect, it } from 'vitest';

import {
  relativeTimeSpan,
  replaceTimestamps,
  timestampAt,
  timestampMarkup,
  writeTimestamp,
} from './timestamps.js';

describe('timestampAt', () => {
  it('reads the instant and the style where the text says', () => {
    expect(timestampAt('mira <t:1735689600:R>', 5)).toEqual({
      timestamp: { unix: 1735689600, style: 'R' },
      length: 16,
    });
    expect(timestampAt('<t:0>', 0)).toEqual({ timestamp: { unix: 0, style: 'f' }, length: 5 });
    expect(timestampAt('mira <t:1:R>', 0)).toBeNull();
  });

  it('rejects styles that do not exist and instants out of range', () => {
    expect(timestampAt('<t:1:r>', 0)).toBeNull();
    expect(timestampAt('<t:1:s>', 0)).toBeNull();
    expect(timestampAt('<t:8640000000001>', 0)).toBeNull();
    expect(timestampAt('<t:-8640000000000:d>', 0)).toEqual({
      timestamp: { unix: -8640000000000, style: 'd' },
      length: 20,
    });
  });
});

describe('replaceTimestamps', () => {
  it('replaces each valid one and leaves the rest', () => {
    expect(
      replaceTimestamps('a <t:10:t>, b <t:20> y <t:99999999999999:R>', (t) => `«${t.style}»`),
    ).toBe('a «t», b «f» y <t:99999999999999:R>');
    expect(replaceTimestamps('nada', () => 'x')).toBe('nada');
  });
});

describe('timestampMarkup', () => {
  it('is the markup the tokenizer reads back', () => {
    const markup = timestampMarkup({ unix: 1735689600, style: 'R' });
    expect(markup).toBe('<t:1735689600:R>');
    expect(timestampAt(markup, 0)?.timestamp).toEqual({ unix: 1735689600, style: 'R' });
  });
});

describe('relativeTimeSpan', () => {
  const now = Date.UTC(2026, 9, 26, 12);
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;

  it('the relative span, with its sign and rounded like Discord', () => {
    expect(relativeTimeSpan(now + 400, now)).toEqual({ value: 0, unit: 'second' });
    expect(relativeTimeSpan(now - 44_000, now)).toEqual({ value: -44, unit: 'second' });
    expect(relativeTimeSpan(now - 45_000, now)).toEqual({ value: -1, unit: 'minute' });
    expect(relativeTimeSpan(now + 44 * MINUTE, now)).toEqual({ value: 44, unit: 'minute' });
    expect(relativeTimeSpan(now + 50 * MINUTE, now)).toEqual({ value: 1, unit: 'hour' });
    expect(relativeTimeSpan(now + DAY + 23 * HOUR, now)).toEqual({ value: 2, unit: 'day' });
    expect(relativeTimeSpan(now + 2 * HOUR + 5 * MINUTE, now)).toEqual({ value: 2, unit: 'hour' });
    expect(relativeTimeSpan(now - 3 * DAY, now)).toEqual({ value: -3, unit: 'day' });
    expect(relativeTimeSpan(now + 45 * DAY, now)).toEqual({ value: 1, unit: 'month' });
    expect(relativeTimeSpan(now - 800 * DAY, now)).toEqual({ value: -2, unit: 'year' });
  });
});

describe('writeTimestamp', () => {
  const now = Date.UTC(2026, 9, 26, 12);
  const HOUR = 3_600_000;

  it('R in words, with its number (not `mañana`), and `ahora` below a second', () => {
    expect(writeTimestamp('es', now + 2 * 24 * HOUR, 'R', now)).toBe('dentro de 2 días');
    expect(writeTimestamp('es', now + 30 * HOUR, 'R', now)).toBe('dentro de 1 día');
    expect(writeTimestamp('es', now - HOUR, 'R', now)).toBe('hace 1 hora');
    expect(writeTimestamp('es', now + 300, 'R', now)).toBe('ahora');
    expect(writeTimestamp('en', now + 30_000, 'R', now)).toBe('in 30 seconds');
  });

  it('the other styles with their Intl options, in the language', () => {
    expect(writeTimestamp('es', now, 'D', now)).toBe(
      new Intl.DateTimeFormat('es', { dateStyle: 'long' }).format(now),
    );
    expect(writeTimestamp('en', now, 'd', now)).toBe(
      new Intl.DateTimeFormat('en', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(
        now,
      ),
    );
  });
});

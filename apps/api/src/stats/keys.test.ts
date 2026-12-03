import { describe, expect, it } from 'vitest';

import { hourField, dayField, hourKey, dayKey, parseField, parseKey } from './keys.js';

/** The stats buckets in Valkey (docs/02): in UTC, and round-trip. */
describe('stats buckets', () => {
  // 2026-10-12 23:30 in Madrid (UTC+2) is 21:30 UTC: the bucket is the 12th at 21.
  const instant = Date.parse('2026-10-12T21:30:00Z');

  it('the day and the hour come from the instant in UTC, never from anyone’s time zone', () => {
    expect(dayKey(42n, instant)).toBe('stats:d:42:20261012');
    expect(hourKey(42n, instant)).toBe('stats:h:42:2026101221');
    // Just before midnight UTC and just after: two different days.
    expect(dayKey(1n, Date.parse('2026-10-12T23:59:59Z'))).toBe('stats:d:1:20261012');
    expect(dayKey(1n, Date.parse('2026-10-13T00:00:00Z'))).toBe('stats:d:1:20261013');
  });

  it('a key reads back', () => {
    expect(parseKey(dayKey(42n, instant))).toEqual({
      kind: 'day',
      guildId: 42n,
      day: '2026-10-12',
    });
    expect(parseKey(hourKey(42n, instant))).toEqual({
      kind: 'hour',
      guildId: 42n,
      hour: new Date('2026-10-12T21:00:00Z'),
    });
  });

  it('what isn’t ours isn’t read', () => {
    expect(parseKey('stats:dirty')).toBeNull();
    expect(parseKey('stats:d:42:2026101')).toBeNull();
    expect(parseKey('stats:h:42:20261012')).toBeNull();
    expect(parseKey('stats:d:42:2026101221')).toBeNull();
    expect(parseKey('stats:h:42:2026101225')).toBeNull();
    expect(parseKey('voice:guild:42')).toBeNull();
    // 0.0.20's names (`estad:`): nobody has written them since 0.0.21.
    expect(parseKey('estad:d:42:20261012')).toBeNull();
  });

  it('a field carries the series, the channel and the person (the hourly one, no person)', () => {
    expect(dayField(1, 10n, 20n)).toBe('1:10:20');
    expect(hourField(1, 10n)).toBe('1:10');
    expect(parseField('1:10:20')).toEqual({ series: 1, target: 10n, user: 20n });
    expect(parseField('1:10')).toEqual({ series: 1, target: 10n, user: 0n });
    expect(parseField('x:10')).toBeNull();
    expect(parseField('1:10:20:30')).toBeNull();
  });
});

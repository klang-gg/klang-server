import { describe, expect, it } from 'vitest';

import { roundedWait, formatterFor, countdownClock, timeAgoSpan, durationUnit } from './format.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.parse('2026-10-11T12:00:00Z');

describe('timeAgoSpan (the "… ago" of what was played)', () => {
  it('each span in its unit, rounding down', () => {
    expect(timeAgoSpan(now - 30_000, now)).toEqual({ value: 0, unit: 'second' });
    expect(timeAgoSpan(now - 5 * MINUTE, now)).toEqual({ value: 5, unit: 'minute' });
    expect(timeAgoSpan(now - 3 * HOUR - 59 * MINUTE, now)).toEqual({
      value: 3,
      unit: 'hour',
    });
    expect(timeAgoSpan(now - 23 * HOUR, now)).toEqual({ value: 23, unit: 'hour' });
    expect(timeAgoSpan(now - 2 * DAY, now)).toEqual({ value: 2, unit: 'day' });
    expect(timeAgoSpan(now - 15 * DAY, now)).toEqual({ value: 2, unit: 'week' });
    expect(timeAgoSpan(now - 80 * DAY, now)).toEqual({ value: 2, unit: 'month' });
  });

  it('something in the future (a clock running fast) is now', () => {
    expect(timeAgoSpan(now + HOUR, now)).toEqual({ value: 0, unit: 'second' });
  });
});

describe('time ago, in the language', () => {
  it('in Spanish and English, as Intl says it', () => {
    expect(formatterFor('es').timeAgo(now - 3 * HOUR, now)).toBe('hace 3 horas');
    expect(formatterFor('es').timeAgo(now - 2 * DAY, now)).toBe('anteayer');
    expect(formatterFor('es').timeAgo(now - 1 * DAY, now)).toBe('ayer');
    expect(formatterFor('es').timeAgo(now - 4 * DAY, now)).toBe('hace 4 días');
    expect(formatterFor('en').timeAgo(now - 3 * HOUR, now)).toBe('3 hours ago');
    expect(formatterFor('en').timeAgo(now - 10_000, now)).toBe('now');
  });
});

describe('durations (slowmode and timeout)', () => {
  it('in the largest unit that measures it exactly', () => {
    expect(durationUnit(5)).toEqual({ value: 5, unit: 'second' });
    expect(durationUnit(60)).toEqual({ value: 1, unit: 'minute' });
    expect(durationUnit(90)).toEqual({ value: 90, unit: 'second' });
    expect(durationUnit(7200)).toEqual({ value: 2, unit: 'hour' });
    expect(durationUnit(86_400)).toEqual({ value: 1, unit: 'day' });
    expect(durationUnit(604_800)).toEqual({ value: 1, unit: 'week' });
  });

  it('with Intl, in each language', () => {
    expect(formatterFor('es').duration(300)).toBe('5 minutos');
    expect(formatterFor('en').duration(3600)).toBe('1 hour');
    expect(formatterFor('es').duration(10, 'short')).toBe('10 s');
  });

  it('the countdown like a clock, and from a day on in days', () => {
    expect(countdownClock(8)).toBe('0:08');
    expect(countdownClock(299.2)).toBe('5:00');
    expect(countdownClock(3_900)).toBe('1:05:00');
    expect(countdownClock(86_400)).toBeNull();
    expect(formatterFor('es').countdown(2 * 86_400 - 5)).toBe('2 días');
  });
});

describe('roundedWait (when you can join or write, docs/02, raid protection)', () => {
  it('rounds up to minutes, hours or days', () => {
    expect(roundedWait(0)).toBe(60);
    expect(roundedWait(5)).toBe(60);
    expect(roundedWait(61)).toBe(120);
    expect(roundedWait(7 * 60 - 1)).toBe(7 * 60);
    expect(roundedWait(3_599)).toBe(3_600);
    expect(roundedWait(3_601)).toBe(7_200);
    expect(roundedWait(86_399)).toBe(86_400);
    expect(roundedWait(6 * 86_400 + 1)).toBe(7 * 86_400);
  });

  it('in words, in the language', () => {
    expect(formatterFor('es').timeLeft(7 * 60 - 3)).toBe('7 minutos');
    expect(formatterFor('es').timeLeft(90 * 60)).toBe('2 horas');
    expect(formatterFor('en').timeLeft(3 * 86_400 - 10)).toBe('3 days');
  });
});

describe('message timestamps (<t:…>, docs/00, basic markdown)', () => {
  it('R in words, with its number (not `mañana`), and `ahora` below a second', () => {
    const es = formatterFor('es');
    expect(es.timestamp(now + 2 * HOUR, 'R', now)).toBe('dentro de 2 horas');
    expect(es.timestamp(now - DAY, 'R', now)).toBe('hace 1 día');
    expect(es.timestamp(now, 'R', now)).toBe('ahora');
    expect(formatterFor('en').timestamp(now + 30_000, 'R', now)).toBe('in 30 seconds');
  });

  it('each style, in the language (and the time zone) of whoever reads it', () => {
    // Midday UTC: the same day in any zone the machine has.
    const es = formatterFor('es');
    const en = formatterFor('en');
    expect(es.timestamp(now, 'd', now)).toBe('11/10/2026');
    expect(en.timestamp(now, 'd', now)).toBe('10/11/2026');
    expect(es.timestamp(now, 'D', now)).toBe('11 de octubre de 2026');
    expect(en.timestamp(now, 'D', now)).toBe('October 11, 2026');
    expect(es.timestamp(now, 't', now)).toMatch(/^\d{1,2}:\d{2}$/);
    expect(es.timestamp(now, 'T', now)).toMatch(/^\d{1,2}:\d{2}:\d{2}$/);
    expect(es.timestamp(now, 'f', now)).toMatch(/^11 de octubre de 2026 a las \d{1,2}:\d{2}$/);
    // As `Intl` writes them: `a las` in the long one, a comma with the weekday.
    expect(es.timestamp(now, 'F', now)).toMatch(/^domingo, 11 de octubre de 2026, \d{1,2}:\d{2}$/);
    expect(es.fullTimestamp(now)).toBe(es.timestamp(now, 'F', now));
  });
});

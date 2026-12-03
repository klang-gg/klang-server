import { afterEach, describe, expect, it, vi } from 'vitest';

import { createExpiryScheduler, nextExpiryAfter } from './custom-status.js';

const at = (iso: string) => Date.parse(iso);
const status = (text: string, expiresAt: string | null = null) => ({
  text,
  emoji: null,
  expiresAt,
});

describe('the custom statuses’ expiry clock', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('knows the soonest expiry after a moment, skipping the ones without one', () => {
    const all = [
      status('a'),
      null,
      status('b', '2026-11-27T13:00:00.000Z'),
      status('c', '2026-11-27T12:30:00.000Z'),
    ];
    expect(nextExpiryAfter(all, at('2026-11-27T12:00:00Z'))).toBe(at('2026-11-27T12:30:00Z'));
    // The ones already over (by the clock) don't count again.
    expect(nextExpiryAfter(all, at('2026-11-27T12:30:00Z'))).toBe(at('2026-11-27T13:00:00Z'));
    expect(nextExpiryAfter([status('a'), null], 0)).toBeNull();
  });

  it('keeps one timer, moved or cleared by each call', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    const due = vi.fn();
    const schedule = createExpiryScheduler(due);
    schedule(at('2026-11-27T12:30:00Z'));
    schedule(at('2026-11-27T12:10:00Z'));
    vi.advanceTimersByTime(10 * 60_000 + 100);
    expect(due).toHaveBeenCalledTimes(1);
    schedule(at('2026-11-27T12:20:00Z'));
    schedule(null);
    vi.advanceTimersByTime(60 * 60_000);
    expect(due).toHaveBeenCalledTimes(1);
  });
});

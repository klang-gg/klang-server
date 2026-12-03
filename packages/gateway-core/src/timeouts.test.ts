import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTimeoutWatcher } from './timeouts.js';

/**
 * The end of a timeout of someone who is connected (docs/04, timeouts): when it ends,
 * their view is rebuilt once, with no jobs that sweep the database.
 */
describe('createTimeoutWatcher', () => {
  const {
    watch: watchTimeout,
    onEnd: onTimeoutEnd,
    count: watchedTimeoutCount,
  } = createTimeoutWatcher();
  const notices: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    notices.length = 0;
    onTimeoutEnd((guildId, userId) => notices.push(`${guildId}:${userId}`));
  });

  afterEach(() => {
    // Whatever a test leaves scheduled doesn't fire in the next one.
    for (const id of ['1', '2', '3']) watchTimeout(id, '9', null);
    vi.useRealTimers();
  });

  it("when the timeout ends, rebuilds that person's view once", () => {
    const now = Date.now();
    watchTimeout('1', '9', new Date(now + 60_000), now);

    vi.advanceTimersByTime(59_000);
    expect(notices).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(notices).toEqual(['1:9']);
    expect(watchedTimeoutCount()).toBe(0);
  });

  it('a past time or null schedules nothing, and removes whatever there was', () => {
    const now = Date.now();
    watchTimeout('2', '9', new Date(now - 1), now);
    expect(watchedTimeoutCount()).toBe(0);

    watchTimeout('2', '9', new Date(now + 60_000), now);
    expect(watchedTimeoutCount()).toBe(1);
    // It was lifted early: there is nothing left to wait for.
    watchTimeout('2', '9', null, now);
    vi.advanceTimersByTime(120_000);
    expect(notices).toEqual([]);
  });

  it('if the duration changes, the new one counts and not both', () => {
    const now = Date.now();
    watchTimeout('3', '9', new Date(now + 600_000), now);
    watchTimeout('3', '9', new Date(now + 60_000), now);
    watchTimeout('3', '9', new Date(now + 60_000), now);
    expect(watchedTimeoutCount()).toBe(1);

    vi.advanceTimersByTime(700_000);
    expect(notices).toEqual(['3:9']);
  });
});

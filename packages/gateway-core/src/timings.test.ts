import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createLatencyHistogram,
  createStopwatch,
  createTimingWindow,
  percentile,
  scheduleTimingSummaries,
  type TimingSummary,
} from './timings.js';

/** A clock that only moves when told to. */
function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let at = 1000;
  return {
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 100)).toBe(100);
  });

  it('handles one value, none and the bottom end', () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 95)).toBe(42);
    expect(percentile([], 50)).toBe(0);
    expect(percentile([1, 2, 3], 0)).toBe(1);
  });

  it('rounds the rank up, never down', () => {
    // 95 % of 10 is 9.5: the 10th value, not the 9th.
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  });
});

describe('createStopwatch', () => {
  it('measures each phase since the previous lap, and the total', () => {
    const clock = fakeClock();
    const watch = createStopwatch(clock.now);
    clock.advance(3);
    watch.lap('ticket');
    clock.advance(20);
    watch.lap('queries');
    clock.advance(2);
    watch.lap('write');
    expect(watch.finish()).toEqual({ ticket: 3, queries: 20, write: 2, total: 25 });
  });

  it('adds up a phase that comes back, and a split is a partial total', () => {
    const clock = fakeClock();
    const watch = createStopwatch(clock.now);
    clock.advance(4);
    watch.lap('subscribe');
    clock.advance(10);
    watch.lap('queries');
    clock.advance(1);
    watch.lap('subscribe');
    watch.split('ready');
    clock.advance(30);
    watch.lap('guild_creates');
    expect(watch.finish()).toEqual({
      subscribe: 5,
      queries: 10,
      ready: 15,
      guild_creates: 30,
      total: 45,
    });
  });
});

describe('createTimingWindow', () => {
  it('is empty until something is observed, and empties when drained', () => {
    const window = createTimingWindow();
    expect(window.drain()).toBeNull();
    window.observe({ total: 10 });
    expect(window.drain()).not.toBeNull();
    expect(window.drain()).toBeNull();
  });

  it('summarizes count, p50, p95 and max per phase, rounded to a tenth', () => {
    const window = createTimingWindow();
    for (let index = 1; index <= 20; index++) {
      window.observe({ ticket: 1.04, queries: index, total: index + 1.04 });
    }
    expect(window.drain()).toEqual({
      count: 20,
      phases: {
        ticket: { p50: 1, p95: 1, max: 1 },
        queries: { p50: 10, p95: 19, max: 20 },
        total: { p50: 11, p95: 20, max: 21 },
      },
    });
  });

  it('summarizes a phase only some handshakes have over those that have it', () => {
    const window = createTimingWindow();
    window.observe({ queries: 10, total: 12 });
    window.observe({ queries: 20, guild_creates: 50, total: 80 });
    const summary = window.drain();
    expect(summary?.count).toBe(2);
    expect(summary?.phases['guild_creates']).toEqual({ p50: 50, p95: 50, max: 50 });
    expect(Object.keys(summary?.phases ?? {})).toEqual(['queries', 'total', 'guild_creates']);
  });

  it('past the sample limit keeps the count and the max exact and memory bounded', () => {
    // A random that always lands outside the reservoir: what's kept is the first five.
    const window = createTimingWindow({ limit: 5, random: () => 0.999 });
    for (let index = 1; index <= 1000; index++) window.observe({ total: index });
    const summary = window.drain();
    expect(summary?.count).toBe(1000);
    expect(summary?.phases['total']?.max).toBe(1000);
    expect(summary?.phases['total']?.p95).toBe(5);
  });

  it('replaces a kept sample when the reservoir picks it', () => {
    // Always the first slot: the last one observed ends up there.
    const window = createTimingWindow({ limit: 2, random: () => 0 });
    window.observe({ total: 1 });
    window.observe({ total: 2 });
    window.observe({ total: 300 });
    const summary = window.drain();
    expect(summary?.count).toBe(3);
    // Kept: 300 and 2.
    expect(summary?.phases['total']).toEqual({ p50: 2, p95: 300, max: 300 });
  });
});

describe('createLatencyHistogram', () => {
  it('renders cumulative buckets in seconds, per phase', () => {
    const histogram = createLatencyHistogram([10, 100]);
    histogram.observe({ queries: 5, total: 50 });
    histogram.observe({ queries: 50, total: 500 });
    expect(histogram.render('dc_test_seconds', 'A test.')).toEqual([
      '# HELP dc_test_seconds A test.',
      '# TYPE dc_test_seconds histogram',
      'dc_test_seconds_bucket{phase="queries",le="0.01"} 1',
      'dc_test_seconds_bucket{phase="queries",le="0.1"} 2',
      'dc_test_seconds_bucket{phase="queries",le="+Inf"} 2',
      'dc_test_seconds_sum{phase="queries"} 0.055',
      'dc_test_seconds_count{phase="queries"} 2',
      'dc_test_seconds_bucket{phase="total",le="0.01"} 0',
      'dc_test_seconds_bucket{phase="total",le="0.1"} 1',
      'dc_test_seconds_bucket{phase="total",le="+Inf"} 2',
      'dc_test_seconds_sum{phase="total"} 0.55',
      'dc_test_seconds_count{phase="total"} 2',
    ]);
  });

  it('with nothing observed, only the header', () => {
    expect(createLatencyHistogram().render('dc_test_seconds', 'A test.')).toHaveLength(2);
  });
});

describe('scheduleTimingSummaries', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports each window with handshakes every interval, and nothing for an empty one', () => {
    vi.useFakeTimers();
    const identify = createTimingWindow();
    const resume = createTimingWindow();
    const reports: [string, TimingSummary][] = [];
    const stop = scheduleTimingSummaries({ identify, resume }, (handshake, summary) => {
      reports.push([handshake, summary]);
    });

    identify.observe({ total: 40 });
    vi.advanceTimersByTime(10 * 60_000);
    expect(reports.map(([handshake, summary]) => [handshake, summary.count])).toEqual([
      ['identify', 1],
    ]);

    // An empty window: no line at all.
    vi.advanceTimersByTime(10 * 60_000);
    expect(reports).toHaveLength(1);

    resume.observe({ total: 5 });
    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(reports).toHaveLength(1);
  });
});

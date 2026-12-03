import { describe, expect, it } from 'vitest';

import { monthsBefore } from './partitions.js';

describe('monthsBefore', () => {
  it('counts calendar months in UTC, not 30-day spans', () => {
    expect(monthsBefore(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-30T23:59:59Z'))).toBe(
      0,
    );
    // A week back on November 2nd is October: the seed's case.
    expect(monthsBefore(new Date('2026-10-26T12:00:00Z'), new Date('2026-11-02T12:00:00Z'))).toBe(
      1,
    );
    expect(monthsBefore(new Date('2026-10-31T23:59:59Z'), new Date('2026-11-01T00:00:00Z'))).toBe(
      1,
    );
    expect(monthsBefore(new Date('2025-12-15T00:00:00Z'), new Date('2026-02-01T00:00:00Z'))).toBe(
      2,
    );
  });

  it('is never negative', () => {
    expect(monthsBefore(new Date('2026-12-01T00:00:00Z'), new Date('2026-11-01T00:00:00Z'))).toBe(
      0,
    );
  });
});

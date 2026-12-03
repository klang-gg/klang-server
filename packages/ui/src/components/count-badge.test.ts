import { describe, expect, it } from 'vitest';

import { countLabel } from './count-badge.js';

describe('countLabel', () => {
  it('the number up to 99, and "99+" above', () => {
    expect(countLabel(1)).toBe('1');
    expect(countLabel(99)).toBe('99');
    expect(countLabel(100)).toBe('99+');
  });

  it('with a cap, "max+" above it (the top bar caps at 9)', () => {
    expect(countLabel(9, 9)).toBe('9');
    expect(countLabel(10, 9)).toBe('9+');
    expect(countLabel(250, 9)).toBe('9+');
  });
});

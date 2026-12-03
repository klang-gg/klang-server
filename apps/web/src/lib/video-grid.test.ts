import { describe, expect, it } from 'vitest';

import { layoutGrid } from './video-grid.js';

describe('repartir', () => {
  it('a single tile takes what the shorter side allows, without overflowing', () => {
    // Wide and short space: the height decides.
    expect(layoutGrid({ width: 1000, height: 180 }, 1, 12)).toEqual({
      width: 320,
      height: 180,
      columns: 1,
    } satisfies ReturnType<typeof layoutGrid>);
    // Narrow and tall space: the width decides.
    const narrow = layoutGrid({ width: 300, height: 1000 }, 1, 12);
    expect(narrow.width).toBe(300);
  });

  it('two in a wide space go in a row; in a tall one, one above the other', () => {
    expect(layoutGrid({ width: 1000, height: 300 }, 2, 12).columns).toBe(2);
    expect(layoutGrid({ width: 400, height: 700 }, 2, 12).columns).toBe(1);
  });

  it('never overflows the space', () => {
    for (const count of [1, 2, 3, 5, 10]) {
      const space: Parameters<typeof layoutGrid>[0] = { width: 640, height: 420 };
      const { width, height, columns } = layoutGrid(space, count, 12);
      const rows = Math.ceil(count / columns);
      expect(columns * width + (columns - 1) * 12).toBeLessThanOrEqual(space.width);
      expect(rows * height + (rows - 1) * 12).toBeLessThanOrEqual(space.height);
    }
  });
});

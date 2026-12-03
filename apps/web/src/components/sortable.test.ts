import type { GuildRole } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { distinctPositions } from './sortable.js';

const roles = (...positions: number[]): GuildRole[] =>
  positions.map((position, i) => ({ id: String(i + 1), position }) as GuildRole);

describe('distinctPositions', () => {
  it('without ties, the same ones, from highest to lowest', () => {
    expect(distinctPositions(roles(2, 5, 3))).toEqual([5, 3, 2]);
  });

  it('a tie is resolved by going down one: that way reordering them changes something', () => {
    expect(distinctPositions(roles(3, 3, 1))).toEqual([3, 2, 1]);
  });

  it('if there is no room left above @everyone, they are numbered from 1', () => {
    expect(distinctPositions(roles(1, 1, 1))).toEqual([3, 2, 1]);
  });
});

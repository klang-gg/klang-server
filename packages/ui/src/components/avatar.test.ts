import { describe, expect, it } from 'vitest';

import { presenceCutout } from './avatar.js';

describe('presenceCutout', () => {
  it("in lists, a hole around the dot that sticks out 2 px, the dot's radius plus the gap", () => {
    // md: a 10 px dot whose box ends 2 px past the corner, so its centre is 3 px inside.
    expect(presenceCutout('md')).toBe(
      'radial-gradient(circle at calc(100% - 3px) calc(100% - 3px), transparent 7px, #000 8px)',
    );
  });

  it("on the profile's 80 px avatar, the dot sits inside the 6 px ring", () => {
    // xl: an 18 px dot 5 px in from the corner, so its centre is at 66 px of 80 (26 px from the
    // avatar's centre on each axis) and its edge stays inside the ring's outer circle (46 px).
    expect(presenceCutout('xl')).toBe(
      'radial-gradient(circle at calc(100% - 14px) calc(100% - 14px), transparent 12.5px, #000 13.5px)',
    );
    expect(Math.hypot(26, 26) + 9).toBeLessThanOrEqual(46);
  });
});

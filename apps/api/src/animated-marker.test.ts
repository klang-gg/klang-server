import { describe, expect, it } from 'vitest';

import { withAnimatedMark } from './avatars.js';

describe('withAnimatedMark', () => {
  it('puts a_ in front of the name of animated images, and leaves static ones as they were', () => {
    expect(withAnimatedMark('iconos/1/2.webp', true)).toBe('iconos/1/a_2.webp');
    expect(withAnimatedMark('avatars/1/2.gif', true)).toBe('avatars/1/a_2.gif');
    expect(withAnimatedMark('banners/1/2.png', false)).toBe('banners/1/2.png');
  });
});

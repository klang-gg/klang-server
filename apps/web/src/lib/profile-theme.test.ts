import type { ProfileColors } from '@klang/shared';
import { contrastRatio } from '@klang/ui';
import { describe, expect, it } from 'vitest';

import { hexOf, profileThemeOf, veilFor } from './profile-theme.js';

const channels = (color: number): [number, number, number] => [
  (color >> 16) & 0xff,
  (color >> 8) & 0xff,
  color & 0xff,
];

/** The body's colour at a point of the gradient, under the veil, as the browser paints it. */
function bodyAt(
  colors: ProfileColors,
  t: number,
  veil: readonly [number, number, number],
  alpha: number,
): string {
  const [a, b] = [channels(colors[0]), channels(colors[1])];
  const at = (i: 0 | 1 | 2) => {
    const mixed = a[i] + (b[i] - a[i]) * t;
    return Math.round(mixed + (veil[i] - mixed) * alpha);
  };
  return hexOf((at(0) << 16) | (at(1) << 8) | at(2));
}

describe('the two-colour profile theme', () => {
  it('none without colours', () => {
    expect(profileThemeOf(null)).toBeNull();
    expect(profileThemeOf(undefined)).toBeNull();
  });

  it('light text on dark colours, dark text on light ones, with a thin veil', () => {
    const dark = profileThemeOf([0x1b1035, 0x000000]);
    expect(dark?.tone).toBe('light');
    expect(dark?.veil).toBeLessThanOrEqual(0.3);
    const light = profileThemeOf([0xfff3c4, 0xffffff]);
    expect(light?.tone).toBe('dark');
    expect(light?.veil).toBeLessThanOrEqual(0.3);
  });

  it('whatever the pair, its dimmest text reaches 4.5:1 all over the body', () => {
    const steps = [0x00, 0x55, 0x80, 0xaa, 0xff];
    const palette = steps.flatMap((r) =>
      steps.flatMap((g) => steps.map((b) => (r << 16) | (g << 8) | b)),
    );
    let checked = 0;
    for (let i = 0; i < palette.length; i += 7) {
      for (let j = 0; j < palette.length; j += 11) {
        const colors: ProfileColors = [palette[i] ?? 0, palette[j] ?? 0];
        const theme = profileThemeOf(colors);
        expect(theme).not.toBeNull();
        if (!theme) continue;
        const veil = theme.tone === 'light' ? ([0, 0, 0] as const) : ([255, 255, 255] as const);
        const muted = (theme.style as Record<string, string>)['--color-muted'] ?? '';
        for (const t of [0, 0.25, 0.5, 0.75, 1]) {
          // 4.45: the browser rounds the blend the same way, give or take one level.
          expect(contrastRatio(muted, bodyAt(colors, t, veil, theme.veil))).toBeGreaterThan(4.45);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("the avatar ring's hole gets the same veil over exactly the strip, where the body has none", () => {
    const theme = profileThemeOf([0x5b3db4, 0x1c1230]);
    expect(theme).not.toBeNull();
    if (!theme) return;
    const body = String(theme.backgroundStyle.backgroundImage);
    const hole = String(theme.ringVeil.backgroundImage);
    // The body: nothing over the strip's height, then the veil. The hole: the opposite, so the
    // two add up to one veil everywhere around the avatar.
    const veil = /transparent 6rem, (rgb\([^)]*\)) 6rem/.exec(body)?.[1];
    expect(veil).toBeDefined();
    expect(hole).toBe(`linear-gradient(to bottom, ${veil ?? ''} 6rem, transparent 6rem)`);
  });

  it('the hardest pair, black to white, still finds a veil', () => {
    expect(veilFor('light', [0x000000, 0xffffff])).not.toBeNull();
    expect(profileThemeOf([0x000000, 0xffffff])?.veil).toBeLessThanOrEqual(0.9);
  });
});

import { describe, expect, it } from 'vitest';

import {
  KLANG_COLORS,
  isOnlyThemeLink,
  themeLinksIn,
  RADIUS_SCALE,
  TEXT_SCALE,
  CONTRAST_PAIRS,
  KLANG_THEMES,
  OVERTURE_THEMES,
  contrastWarnings,
  contrastRatio,
  createThemeSchema,
  themeDataSchema,
  deriveAccent,
  themeVariables,
  type Appearance,
  type ThemeData,
} from './themes.js';

const dark: ThemeData = {
  version: 1,
  base: 'dark',
  colors: KLANG_COLORS.dark,
  gradient: null,
  background: null,
};

describe('Klang themes', () => {
  it('are eight, with distinct ids, and pass their own schema', () => {
    expect(KLANG_THEMES).toHaveLength(8);
    expect(new Set(KLANG_THEMES.map((t) => t.id)).size).toBe(8);
    for (const theme of KLANG_THEMES) {
      expect(themeDataSchema.safeParse(theme.data).success, theme.id).toBe(true);
    }
  });

  // The same quality floor as tokens.test.ts for the usual ones (docs/08).
  describe.each([
    ...KLANG_THEMES.map((t) => [t.id, t.data.colors] as const),
    ...OVERTURE_THEMES.map((t) => [t.id, t.data.colors] as const),
    ['klang-dark', KLANG_COLORS.dark] as const,
    ['klang-light', KLANG_COLORS.light] as const,
  ])('%s', (_id, colors) => {
    it.each(CONTRAST_PAIRS.map(([a, b, min]) => [a, b, min] as const))(
      '%s on %s reaches %f:1',
      (foreground, background, min) => {
        const ratio = contrastRatio(colors[foreground], colors[background]);
        expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(min);
      },
    );

    it('warns about nothing', () => {
      expect(contrastWarnings(colors)).toEqual([]);
    });

    it('the presence does not share a colour with the accent', () => {
      expect(colors.accent).not.toBe(colors.online);
      expect(colors.accent).not.toBe(colors.idle);
      expect(colors.accent).not.toBe(colors.dnd);
    });
  });
});

describe('the theme schema', () => {
  it('accepts a complete theme and lowercases the colours', () => {
    const parsed = themeDataSchema.parse({
      ...dark,
      colors: { ...dark.colors, accent: '#6D4AFF' },
    });
    expect(parsed.colors.accent).toBe('#6d4aff');
  });

  it('rejects extra keys: a theme carries nothing that is not its own', () => {
    expect(themeDataSchema.safeParse({ ...dark, css: 'body{}' }).success).toBe(false);
    expect(
      themeDataSchema.safeParse({ ...dark, colors: { ...dark.colors, extra: '#000000' } }).success,
    ).toBe(false);
  });

  it('only allows #rrggbb colours (and #rrggbbaa for the border)', () => {
    for (const bad of [
      'red',
      'rgb(0,0,0)',
      '#fff',
      'var(--x)',
      '#000000; background:url(x)',
      '#0000001',
    ]) {
      expect(
        themeDataSchema.safeParse({ ...dark, colors: { ...dark.colors, accent: bad } }).success,
        bad,
      ).toBe(false);
    }
    expect(
      themeDataSchema.safeParse({
        ...dark,
        colors: { ...dark.colors, accent: '#6d4aff80' },
      }).success,
    ).toBe(false);
    expect(
      themeDataSchema.safeParse({
        ...dark,
        colors: { ...dark.colors, border: '#ffffff20' },
      }).success,
    ).toBe(true);
  });

  it('does not save a text that cannot be read on the panel, the frame or the gradient', () => {
    expect(
      themeDataSchema.safeParse({
        ...dark,
        colors: { ...dark.colors, textPrimary: '#18181b' },
      }).success,
    ).toBe(false);
    expect(
      themeDataSchema.safeParse({
        ...dark,
        gradient: { angle: 90, colors: ['#0b0b0e', '#f0f0f0'] },
      }).success,
    ).toBe(false);
    expect(
      themeDataSchema.safeParse({
        ...dark,
        gradient: { angle: 90, colors: ['#0b0b0e', '#2a1840'] },
      }).success,
    ).toBe(true);
  });

  it('the gradient has a fixed shape: angle and two to three colours', () => {
    for (const gradient of [
      { angle: 400, colors: ['#000000', '#111111'] },
      { angle: 90, colors: ['#000000'] },
      { angle: 90, colors: ['#000000', '#111111', '#222222', '#333333'] },
      { angle: 90, colors: ['#000000', '#111111'], kind: 'radial' },
    ]) {
      expect(themeDataSchema.safeParse({ ...dark, gradient: gradient }).success).toBe(false);
    }
  });

  it('the background image is a URL with nothing to escape the url("…") with', () => {
    const background = (url: string) => ({ url, visibility: 40, blur: 0 });
    expect(
      themeDataSchema.safeParse({
        ...dark,
        background: background('https://cdn.klangcdn.com/temas/1/2.webp'),
      }).success,
    ).toBe(true);
    for (const url of [
      'https://cdn.klangcdn.com/temas/1/2.webp")',
      'https://cdn.klangcdn.com/temas/1/2.webp) , url(https://x',
      "https://cdn.klangcdn.com/temas/1/2.webp'",
      'javascript:alert(1)',
      'https://cdn.klangcdn.com/temas/1/%22.webp',
      'https://cdn.klangcdn.com/temas/1/a b.webp',
      'data:image/png;base64,AAAA',
    ]) {
      expect(themeDataSchema.safeParse({ ...dark, background: background(url) }).success, url).toBe(
        false,
      );
    }
    expect(
      themeDataSchema.safeParse({
        ...dark,
        background: { url: 'https://cdn.klangcdn.com/temas/1/2.webp', visibility: 95, blur: 0 },
      }).success,
    ).toBe(false);
  });

  it('the name is 1 to 32 characters, without control characters', () => {
    expect(createThemeSchema.safeParse({ name: '  ', data: dark }).success).toBe(false);
    expect(createThemeSchema.safeParse({ name: 'a'.repeat(33), data: dark }).success).toBe(false);
    expect(createThemeSchema.safeParse({ name: 'Uno\u0007', data: dark }).success).toBe(false);
    expect(createThemeSchema.parse({ name: '  Noche  ', data: dark }).name).toBe('Noche');
  });
});

describe('deriving the accent', () => {
  it.each([
    ['#6d4aff', 'dark'],
    ['#ffd60a', 'dark'],
    ['#1a1a40', 'dark'],
    ['#e0e0ff', 'light'],
    ['#3ba55d', 'light'],
    ['#ff0055', 'light'],
  ] as const)('with %s on %s, the accent text and the text on top can be read', (color, base) => {
    const colors = KLANG_COLORS[base];
    const derived = deriveAccent(color, base, colors);
    expect(contrastRatio(derived.accentText, colors.surfaceBase)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(derived.onAccent, derived.accent)).toBeGreaterThanOrEqual(3);
  });
});

describe('theme CSS variables', () => {
  const nothing: Appearance = {
    data: null,
    accent: null,
    textScale: TEXT_SCALE.defaultValue,
    radiusScale: RADIUS_SCALE.defaultValue,
  };

  it('the usual theme, unchanged, sets no variable', () => {
    expect(themeVariables(nothing, 'dark')).toEqual({});
  });

  it('a theme sets all its colours, and the border with transparency in rgb()', () => {
    const variables = themeVariables({ ...nothing, data: dark }, 'light');
    expect(variables['--surface-ground']).toBe('#0b0b0e');
    expect(variables['--border']).toBe('rgb(255 255 255 / 0.071)');
  });

  it('your own accent changes the accent and what derives from it', () => {
    const variables = themeVariables({ ...nothing, accent: '#ff0055' }, 'dark');
    expect(variables['--accent']).toBe('#ff0055');
    expect(variables['--accent-text']).toBeDefined();
  });

  it('font and corners go as a scale', () => {
    const variables = themeVariables({ ...nothing, textScale: 115, radiusScale: 0 }, 'dark');
    expect(variables['--text-scale']).toBe('1.15');
    expect(variables['--radius-scale']).toBe('0');
  });

  it('the gradient and the image go to the frame, the image under a veil', () => {
    const variables = themeVariables(
      {
        ...nothing,
        data: {
          ...dark,
          gradient: { angle: 135, colors: ['#0b0b0e', '#1a1030'] },
          background: { url: 'https://cdn.klangcdn.com/temas/1/2.webp', visibility: 40, blur: 8 },
        },
      },
      'dark',
    );
    expect(variables['--frame-image']).toBe(
      'linear-gradient(135deg, rgb(11 11 14 / 0.600), rgb(26 16 48 / 0.600)), url("https://cdn.klangcdn.com/temas/1/2.webp")',
    );
    expect(variables['--frame-blur']).toBe('8px');
  });
});

describe('theme links in a message', () => {
  const host = 'app.klang.gg';
  it('finds this web themes, without repeats', () => {
    expect(
      themeLinksIn(
        'mira https://app.klang.gg/themes/123, y https://app.klang.gg/themes/456 o https://app.klang.gg/themes/123',
        host,
      ),
    ).toEqual(['123', '456']);
  });

  it('those of another web, or with a longer path, no', () => {
    expect(themeLinksIn('https://otra.web/themes/123', host)).toEqual([]);
    expect(themeLinksIn('https://app.klang.gg/themes/123/editar', host)).toEqual([]);
    expect(themeLinksIn('https://app.klang.gg/themes/abc', host)).toEqual([]);
  });

  it('only the link: then only the card is shown', () => {
    expect(isOnlyThemeLink(' https://app.klang.gg/themes/123 ', host)).toBe(true);
    expect(isOnlyThemeLink('mira https://app.klang.gg/themes/123', host)).toBe(false);
  });
});

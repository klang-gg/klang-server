/**
 * Appearance themes (docs/02, themes; docs/08, themes).
 *
 * A theme is **data, never CSS**: a closed object of `#rrggbb` colours, a gradient with a fixed
 * shape and, at most, a background image uploaded through our upload flow. The web turns it
 * into CSS variables (`themeVariables`) and puts them on the root element: no user text
 * reaches a stylesheet, so no injection is possible. The schema is the same on the client and
 * on the API, which validates it again.
 *
 * There are three kinds of theme:
 *
 * - **Klang's** usual ones, dark and light (and "the system one"), which aren't data: they
 *   live in `packages/ui/src/tokens.css`. Their copy goes here (`KLANG_COLORS`) to derive
 *   the accent and to start a new theme from them.
 * - **Ours** (`KLANG_THEMES`): eight more, free for everyone.
 * - **People's**: created by whoever has Plus or Pro, and installed by anyone.
 */
import { z } from 'zod';

/**
 * A snowflake as a string, same as `snowflakeSchema` (user.ts). It's repeated here because
 * user.ts imports this module (the appearance settings) and the other way round would be a
 * cycle that breaks on evaluation.
 */
const snowflakeSchema = z
  .string()
  .regex(/^\d{1,20}$/, { message: 'Invalid ID.' })
  .refine((id) => /^\d{1,20}$/.test(id) && BigInt(id) <= 9_223_372_036_854_775_807n, {
    message: 'Invalid ID.',
  });

// --- Colour ---------------------------------------------------------------------------

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const HEX6 = /^#[0-9a-f]{6}$/;
const HEX6_OR_8 = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/;

/** `#rrggbb` (or `#rrggbbaa`) to channels from 0 to 255. Anything else, black. */
function rgb(hex: string): Rgb {
  const value = hex.slice(1, 7);
  return {
    r: Number.parseInt(value.slice(0, 2), 16) || 0,
    g: Number.parseInt(value.slice(2, 4), 16) || 0,
    b: Number.parseInt(value.slice(4, 6), 16) || 0,
  };
}

function hex({ r, g, b }: Rgb): string {
  const channel = (v: number): string =>
    Math.round(Math.max(0, Math.min(255, v)))
      .toString(16)
      .padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

/** `a` towards `b` in proportion `t` (0 is `a`, 1 is `b`). */
export function mixColors(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return hex({ r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t });
}

function linearChannel(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** Relative luminance (WCAG 2.1). */
export function luminance(color: string): number {
  const { r, g, b } = rgb(color);
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
}

/** WCAG 2.1 contrast between two `#rrggbb`: from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** A 24-bit RGB integer (the settings one) as `#rrggbb`. */
export function hexFromInt(value: number): string {
  return `#${(value & 0xffffff).toString(16).padStart(6, '0')}`;
}

export function intFromHex(value: string): number {
  return Number.parseInt(value.slice(1, 7), 16);
}

// --- Schema ---------------------------------------------------------------------------

/** A `#rrggbb`. In lowercase: so two equal ones are stored the same. */
const colorSchema = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().regex(HEX6, { message: 'Use a #rrggbb color.' }));

/** The separator line: the only one that allows transparency (`#rrggbbaa`). */
const colorWithAlphaSchema = z
  .string()
  .transform((v) => v.trim().toLowerCase())
  .pipe(z.string().regex(HEX6_OR_8, { message: 'Use a #rrggbb or #rrggbbaa color.' }));

/**
 * A theme's colours, with their CSS variable (`packages/ui/src/tokens.css`). The order is the
 * editor's: backgrounds, text, accent, states and borders.
 */
export const THEME_COLOR_VARIABLES = {
  surfaceGround: '--surface-ground',
  surfaceBase: '--surface-base',
  surfaceRaised: '--surface-raised',
  surfaceOverlay: '--surface-overlay',
  surfaceHover: '--surface-hover',
  surfaceSelected: '--surface-selected',
  textPrimary: '--text-primary',
  textSecondary: '--text-secondary',
  textMuted: '--text-muted',
  accent: '--accent',
  accentHover: '--accent-hover',
  accentText: '--accent-text',
  accentSoft: '--accent-soft',
  onAccent: '--on-accent',
  online: '--online',
  idle: '--idle',
  dnd: '--dnd',
  danger: '--danger',
  dangerText: '--danger-text',
  success: '--success',
  warning: '--warning',
  border: '--border',
  borderStrong: '--border-strong',
} as const;

export type ThemeColor = keyof typeof THEME_COLOR_VARIABLES;
export const THEME_COLORS = Object.keys(THEME_COLOR_VARIABLES) as ThemeColor[];

export const themeColorsSchema = z.strictObject({
  surfaceGround: colorSchema,
  surfaceBase: colorSchema,
  surfaceRaised: colorSchema,
  surfaceOverlay: colorSchema,
  surfaceHover: colorSchema,
  surfaceSelected: colorSchema,
  textPrimary: colorSchema,
  textSecondary: colorSchema,
  textMuted: colorSchema,
  accent: colorSchema,
  accentHover: colorSchema,
  accentText: colorSchema,
  accentSoft: colorSchema,
  onAccent: colorSchema,
  online: colorSchema,
  idle: colorSchema,
  dnd: colorSchema,
  danger: colorSchema,
  dangerText: colorSchema,
  success: colorSchema,
  warning: colorSchema,
  border: colorWithAlphaSchema,
  borderStrong: colorSchema,
});
export type ThemeColors = z.infer<typeof themeColorsSchema>;

/** Light or dark: decides the shadows, the `color-scheme` and the loading screen. */
export const themeBaseSchema = z.enum(['dark', 'light']);
export type ThemeBase = z.infer<typeof themeBaseSchema>;

/**
 * The frame gradient: linear, with its angle and two or three colours spread evenly. Fixed
 * shape on purpose: no positions, functions or loose layers.
 */
export const gradientSchema = z.strictObject({
  angle: z.int().min(0).max(360),
  colors: z.array(colorSchema).min(2).max(3),
});
export type Gradient = z.infer<typeof gradientSchema>;

/**
 * The URL of a background image. Only the shape is checked here (no quotes, parentheses,
 * spaces or `%`, which is what it would take to escape a `url("…")`); the API also checks that
 * it's its own, from our storage and under the prefix of whoever made the theme
 * (`temas/<id>/`).
 */
export const backgroundUrlSchema = z
  .string()
  .max(512)
  .regex(/^https?:\/\/[A-Za-z0-9.:-]+(?:\/[A-Za-z0-9._-]+)+$/, {
    message: 'Upload the image again.',
  });

/** How visible the background image can be at most: above it, the frame stops being readable. */
export const BACKGROUND_MAX_VISIBILITY = 80;
/** Above this the editor warns that the frame's text may be hard to read. */
export const BACKGROUND_RECOMMENDED_VISIBILITY = 50;
export const BACKGROUND_MAX_BLUR = 24;

export const themeBackgroundSchema = z.strictObject({
  url: backgroundUrlSchema,
  /** In %: how much of the image shows through the veil of the frame colour. */
  visibility: z.int().min(5).max(BACKGROUND_MAX_VISIBILITY),
  /** En px. */
  blur: z.int().min(0).max(BACKGROUND_MAX_BLUR),
});
export type ThemeBackground = z.infer<typeof themeBackgroundSchema>;

/**
 * The minimum contrast that **can't** be skipped: the main text on the panel and on the frame
 * (and on each gradient colour, which is the frame). Below 3:1 the app can't be read and it
 * isn't saved. Between 3 and 4.5 it's saved with a warning (`contrastWarnings`).
 */
export const THEME_MIN_CONTRAST = 3;

export const themeDataSchema = z
  .strictObject({
    version: z.literal(1),
    base: themeBaseSchema,
    colors: themeColorsSchema,
    gradient: gradientSchema.nullable(),
    background: themeBackgroundSchema.nullable(),
  })
  .superRefine((theme, ctx) => {
    const { textPrimary, surfaceBase, surfaceGround } = theme.colors;
    const backgrounds = [surfaceBase, surfaceGround, ...(theme.gradient?.colors ?? [])];
    if (
      backgrounds.some((background) => contrastRatio(textPrimary, background) < THEME_MIN_CONTRAST)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['colores', 'textPrimary'],
        message: 'The text can’t be read on this background.',
      });
    }
  });
export type ThemeData = z.infer<typeof themeDataSchema>;

export const THEME_NAME_MAX_LENGTH = 32;

export const themeNameSchema = z
  .string()
  .trim()
  .min(1, { message: 'Give the theme a name.' })
  .max(THEME_NAME_MAX_LENGTH, {
    message: `The name can’t be longer than ${String(THEME_NAME_MAX_LENGTH)} characters.`,
  })
  // No control characters: the name shows up in everyone's gallery.
  // eslint-disable-next-line no-control-regex
  .refine((name) => !/[\u0000-\u001f\u007f]/.test(name), { message: 'Invalid name.' });

export const createThemeSchema = z.strictObject({
  name: themeNameSchema,
  data: themeDataSchema,
});
export type CreateThemeInput = z.infer<typeof createThemeSchema>;

export const updateThemeSchema = createThemeSchema.partial();
export type UpdateThemeInput = z.infer<typeof updateThemeSchema>;

/** Whoever made a theme, just enough to sign it in the gallery. */
export const themeAuthorSchema = z.object({
  id: snowflakeSchema,
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});

/** A theme as it comes out of the API. */
export const customThemeSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  author: themeAuthorSchema,
  data: themeDataSchema,
  /** Published: it's visible through its link and in the gallery, and can be installed. */
  published: z.boolean(),
  /** How many people have it installed. */
  installCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Theme = z.infer<typeof customThemeSchema>;

/** `GET /users/@me/themes`: yours and the ones you've installed. */
export const myThemesSchema = z.object({
  own: z.array(customThemeSchema),
  installed: z.array(customThemeSchema),
});
export type MyThemes = z.infer<typeof myThemesSchema>;

/** A gallery page (`GET /themes`), newest first. */
export const themesPageSchema = z.object({
  themes: z.array(customThemeSchema),
});
export type ThemesPage = z.infer<typeof themesPageSchema>;

export const THEMES_PER_PAGE = 24;

export const listThemesSchema = z.object({
  /** The ones before this id (cursor). */
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(THEMES_PER_PAGE),
});

/** How many themes by others each person can have installed. It isn't paid: it's a cap. */
export const MAX_INSTALLED_THEMES = 100;

/** The most a theme's background image can weigh (it's signed into the URL). */
export const THEME_BACKGROUND_MAX_BYTES = 5 * 1024 * 1024;

export const createBackgroundUploadSchema = z.object({
  format: z.enum(['png', 'jpeg', 'webp']),
  size: z.number().int().min(1).max(THEME_BACKGROUND_MAX_BYTES),
});

// --- Klang's ones ---------------------------------------------------------------------

/** What doesn't change from one theme to another: the presence and states of Klang's ones. */
const DARK_STATES = {
  online: '#3ba55d',
  idle: '#e0a33c',
  dnd: '#e5484d',
  danger: '#d63c42',
  dangerText: '#ff6b70',
  success: '#3ba55d',
  warning: '#e0a33c',
} as const;

const LIGHT_STATES = {
  online: '#1f7a3d',
  idle: '#8a5d0d',
  dnd: '#c02a2f',
  danger: '#c02a2f',
  dangerText: '#a8232a',
  success: '#1f7a3d',
  warning: '#8a5d0d',
} as const;

/**
 * The two usual themes, copied from `tokens.css` (a web test checks they don't drift apart).
 * `border` goes with its transparency as `#rrggbbaa`.
 */
export const KLANG_COLORS: Readonly<Record<ThemeBase, ThemeColors>> = {
  dark: {
    surfaceGround: '#0b0b0e',
    surfaceBase: '#131317',
    surfaceRaised: '#1a1a1f',
    surfaceOverlay: '#1c1c21',
    surfaceHover: '#232329',
    surfaceSelected: '#202026',
    textPrimary: '#ececf1',
    textSecondary: '#a3a3ad',
    textMuted: '#8a8a95',
    accent: '#6d4aff',
    accentHover: '#7452ff',
    accentText: '#a99bff',
    accentSoft: '#1f1b36',
    onAccent: '#ffffff',
    ...DARK_STATES,
    border: '#ffffff12',
    borderStrong: '#6b6b78',
  },
  light: {
    surfaceGround: '#efeff2',
    surfaceBase: '#ffffff',
    surfaceRaised: '#f7f7f9',
    surfaceOverlay: '#ffffff',
    surfaceHover: '#ececf0',
    surfaceSelected: '#e3e3e9',
    textPrimary: '#18181b',
    textSecondary: '#52525b',
    textMuted: '#6b6b76',
    accent: '#5b34e0',
    accentHover: '#4a28c4',
    accentText: '#4f2ad0',
    accentSoft: '#efebff',
    onAccent: '#ffffff',
    ...LIGHT_STATES,
    border: '#0f0f1917',
    borderStrong: '#84848f',
  },
};

export const KLANG_THEME_IDS = [
  'midnight',
  'oled',
  'sakura',
  'forest',
  'ember',
  'high-contrast',
  'sand',
  'mist',
] as const;

/**
 * The Overture Pass ones (docs/06): only someone with a live pass can pick them. The API
 * checks it when saving and, if the pass is revoked, the setting goes back to the default.
 */
export const OVERTURE_THEME_IDS = ['overture', 'overture-dawn', 'overture-velvet'] as const;
export type OvertureThemeId = (typeof OVERTURE_THEME_IDS)[number];

export function isOvertureTheme(id: string | null | undefined): id is OvertureThemeId {
  return OVERTURE_THEME_IDS.includes(id as OvertureThemeId);
}

export const klangThemeIdSchema = z.enum([...KLANG_THEME_IDS, ...OVERTURE_THEME_IDS]);
export type KlangThemeId = z.infer<typeof klangThemeIdSchema>;

export interface KlangTheme {
  readonly id: KlangThemeId;
  readonly data: ThemeData;
}

function ourTheme(base: ThemeBase, colors: ThemeColors): ThemeData {
  return { version: 1, base, colors: colors, gradient: null, background: null };
}

/**
 * Our eight, free. They follow docs/08 like the usual ones: neutrals with a tint, the accent
 * in three places, no gradients, and the contrast floor checked in `temas.test.ts` with the
 * same pairs as `tokens.test.ts`. The presence doesn't share a colour with the accent in any.
 */
export const KLANG_THEMES: readonly KlangTheme[] = [
  {
    // Midnight blue: the usual dark one with the coolness pushed to blue.
    id: 'midnight',
    data: ourTheme('dark', {
      surfaceGround: '#080b13',
      surfaceBase: '#0e131e',
      surfaceRaised: '#141a27',
      surfaceOverlay: '#161d2b',
      surfaceHover: '#1d2536',
      surfaceSelected: '#1a2131',
      textPrimary: '#e7ecf6',
      textSecondary: '#a0aac0',
      textMuted: '#8792a9',
      accent: '#2f6be4',
      accentHover: '#2c66dd',
      accentText: '#8db3ff',
      accentSoft: '#142142',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#68738a',
    }),
  },
  {
    // Pure black, for OLED screens and for whoever wants the panel off at night.
    id: 'oled',
    data: ourTheme('dark', {
      surfaceGround: '#000000',
      surfaceBase: '#09090a',
      surfaceRaised: '#111113',
      surfaceOverlay: '#141416',
      surfaceHover: '#1c1c1f',
      surfaceSelected: '#18181b',
      textPrimary: '#f0f0f3',
      textSecondary: '#a5a5ae',
      textMuted: '#8b8b95',
      accent: '#6d4aff',
      accentHover: '#7452ff',
      accentText: '#a99bff',
      accentSoft: '#1a1530',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff14',
      borderStrong: '#696975',
    }),
  },
  {
    // Cherry blossom: greys leaning plum and a raspberry accent.
    id: 'sakura',
    data: ourTheme('dark', {
      surfaceGround: '#100a0d',
      surfaceBase: '#171014',
      surfaceRaised: '#1f161b',
      surfaceOverlay: '#21181d',
      surfaceHover: '#2a1f25',
      surfaceSelected: '#261b21',
      textPrimary: '#f4eaef',
      textSecondary: '#baa7b1',
      textMuted: '#9f8c96',
      accent: '#c93a76',
      accentHover: '#c23670',
      accentText: '#ff9ec6',
      accentSoft: '#36172a',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#7a6670',
    }),
  },
  {
    // Forest: greenish greys and a teal accent, far from the "online" green.
    id: 'forest',
    data: ourTheme('dark', {
      surfaceGround: '#090e0c',
      surfaceBase: '#0f1613',
      surfaceRaised: '#151e1a',
      surfaceOverlay: '#17211c',
      surfaceHover: '#1e2a24',
      surfaceSelected: '#1a251f',
      textPrimary: '#e6efea',
      textSecondary: '#a0b3a9',
      textMuted: '#869a90',
      accent: '#17766b',
      accentHover: '#1a7e72',
      accentText: '#6fd6c6',
      accentSoft: '#11292a',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#66786f',
    }),
  },
  {
    // Ember: warm greys and a copper accent, different from the "idle" amber.
    id: 'ember',
    data: ourTheme('dark', {
      surfaceGround: '#0f0b09',
      surfaceBase: '#16110e',
      surfaceRaised: '#1e1814',
      surfaceOverlay: '#201915',
      surfaceHover: '#29211c',
      surfaceSelected: '#251d18',
      textPrimary: '#f3ece7',
      textSecondary: '#b6a99f',
      textMuted: '#9b8d83',
      accent: '#b24a1c',
      accentHover: '#ba501f',
      accentText: '#ffa47a',
      accentSoft: '#33190e',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#7a6a5f',
    }),
  },
  {
    // High contrast: black, white and a yellow that doesn't get lost. For effortless reading.
    id: 'high-contrast',
    data: ourTheme('dark', {
      surfaceGround: '#000000',
      surfaceBase: '#000000',
      surfaceRaised: '#0d0d0d',
      surfaceOverlay: '#0d0d0d',
      surfaceHover: '#1f1f1f',
      surfaceSelected: '#262626',
      textPrimary: '#ffffff',
      textSecondary: '#e6e6e6',
      textMuted: '#c7c7c7',
      accent: '#ffd60a',
      accentHover: '#ffe14d',
      accentText: '#ffd60a',
      accentSoft: '#2b2400',
      onAccent: '#000000',
      online: '#4ade80',
      idle: '#fbbf24',
      dnd: '#f87171',
      danger: '#d92d2d',
      dangerText: '#ff8a8a',
      success: '#4ade80',
      warning: '#fbbf24',
      border: '#ffffff47',
      borderStrong: '#bdbdbd',
    }),
  },
  {
    // Sand: the light one with paper warmth, short of sepia, and a terracotta accent.
    id: 'sand',
    data: ourTheme('light', {
      surfaceGround: '#f0ece5',
      surfaceBase: '#fffdf9',
      surfaceRaised: '#f8f5ef',
      surfaceOverlay: '#fffdf9',
      surfaceHover: '#ebe6dd',
      surfaceSelected: '#e3ddd2',
      textPrimary: '#211c17',
      textSecondary: '#574e46',
      textMuted: '#6b6259',
      accent: '#ad4c22',
      accentHover: '#963f1a',
      accentText: '#9a431e',
      accentSoft: '#f6e5da',
      onAccent: '#ffffff',
      ...LIGHT_STATES,
      border: '#2a1e1219',
      borderStrong: '#8b8178',
    }),
  },
  {
    // Mist: the light one with a bluish coolness and a blue accent.
    id: 'mist',
    data: ourTheme('light', {
      surfaceGround: '#e8ecf1',
      surfaceBase: '#ffffff',
      surfaceRaised: '#f5f7fa',
      surfaceOverlay: '#ffffff',
      surfaceHover: '#e5e9ef',
      surfaceSelected: '#dbe1e9',
      textPrimary: '#141a22',
      textSecondary: '#4a5462',
      textMuted: '#606a78',
      accent: '#2459d6',
      accentHover: '#1d4cbd',
      accentText: '#1f4fc4',
      accentSoft: '#e7eefc',
      onAccent: '#ffffff',
      ...LIGHT_STATES,
      border: '#0f192d17',
      borderStrong: '#7d8695',
    }),
  },
];

/**
 * The Overture ones: the brand violet (the K's) in three versions. Same docs/08 rules and the
 * same contrast floor (`temas.test.ts`).
 */
export const OVERTURE_THEMES: readonly KlangTheme[] = [
  {
    // Overture: the night with the brand's blue violet.
    id: 'overture',
    data: ourTheme('dark', {
      surfaceGround: '#0a0a18',
      surfaceBase: '#111127',
      surfaceRaised: '#17172f',
      surfaceOverlay: '#191934',
      surfaceHover: '#212142',
      surfaceSelected: '#1d1d3b',
      textPrimary: '#ebebfa',
      textSecondary: '#a4a4c4',
      textMuted: '#8a8aad',
      accent: '#5050ec',
      accentHover: '#5c5cf5',
      accentText: '#a3a3ff',
      accentSoft: '#1c1c4a',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#6c6c8f',
    }),
  },
  {
    // Dawn: the light one with a lavender veil and the same violet.
    id: 'overture-dawn',
    data: ourTheme('light', {
      surfaceGround: '#ecebfa',
      surfaceBase: '#ffffff',
      surfaceRaised: '#f6f6fd',
      surfaceOverlay: '#ffffff',
      surfaceHover: '#e8e8f7',
      surfaceSelected: '#dedef3',
      textPrimary: '#15152b',
      textSecondary: '#4c4c6b',
      textMuted: '#63637f',
      accent: '#4646e0',
      accentHover: '#3a3acb',
      accentText: '#3c3cd0',
      accentSoft: '#ececff',
      onAccent: '#ffffff',
      ...LIGHT_STATES,
      border: '#14143217',
      borderStrong: '#82829a',
    }),
  },
  {
    // Velvet: deeper, towards purple, for whoever wants it warmer.
    id: 'overture-velvet',
    data: ourTheme('dark', {
      surfaceGround: '#0d0812',
      surfaceBase: '#150d1d',
      surfaceRaised: '#1c1326',
      surfaceOverlay: '#1f1529',
      surfaceHover: '#281c34',
      surfaceSelected: '#24182f',
      textPrimary: '#f1eaf8',
      textSecondary: '#b0a3bf',
      textMuted: '#958aa6',
      accent: '#7c4dff',
      accentHover: '#7044f2',
      accentText: '#c0a6ff',
      accentSoft: '#2a1a47',
      onAccent: '#ffffff',
      ...DARK_STATES,
      border: '#ffffff12',
      borderStrong: '#76698a',
    }),
  },
];

export function findKlangTheme(id: string): KlangTheme | undefined {
  return [...KLANG_THEMES, ...OVERTURE_THEMES].find((theme) => theme.id === id);
}

/** The appearance columns of `user_settings`, as Drizzle reads them. */
export interface StoredAppearance {
  readonly themePreset: string | null;
  readonly themeId: bigint | null;
  readonly uiAccent: number | null;
  readonly fontScale: number;
  readonly cornerRadius: number;
}

/**
 * The appearance part of the settings that go over the wire (the API and the gateway's
 * `READY`, the same in both). An id of one of our themes that no longer exists comes out null.
 */
export function appearanceFromSettings(row: StoredAppearance): {
  themePreset: KlangThemeId | null;
  themeId: string | null;
  uiAccent: number | null;
  fontScale: number;
  cornerRadius: number;
} {
  const preset = klangThemeIdSchema.safeParse(row.themePreset);
  return {
    themePreset: preset.success ? preset.data : null,
    themeId: row.themeId?.toString() ?? null,
    uiAccent: row.uiAccent,
    fontScale: row.fontScale,
    cornerRadius: row.cornerRadius,
  };
}

// --- Deriving and warning -------------------------------------------------------------

/**
 * What comes out of a single accent colour: its hover fill, the text that goes on top, its
 * text version (lightened or darkened until it reads on the panel and the frame) and its
 * dissolved version for mentions. It's what keeps "your accent colour" (free) from breaking
 * any theme's contrast.
 */
export function deriveAccent(
  accentColor: string,
  base: ThemeBase,
  colors: Pick<ThemeColors, 'surfaceBase' | 'surfaceGround'>,
): Pick<ThemeColors, 'accent' | 'accentHover' | 'accentText' | 'accentSoft' | 'onAccent'> {
  const dark = base === 'dark';
  const accent = accentColor.toLowerCase();
  const accentHover = mixColors(accent, dark ? '#ffffff' : '#000000', dark ? 0.06 : 0.12);

  // The text on top: white if it reads on both fills; otherwise, almost black.
  const minContrast = Math.min(
    contrastRatio('#ffffff', accent),
    contrastRatio('#ffffff', accentHover),
  );
  const onAccent = minContrast >= 4.5 ? '#ffffff' : '#0b0b0e';

  // Towards white in dark, towards black in light, until reaching 4.5:1.
  const target = dark ? '#ffffff' : '#000000';
  let accentText = accent;
  for (let step = 0; step <= 20; step++) {
    accentText = mixColors(accent, target, step / 20);
    if (
      contrastRatio(accentText, colors.surfaceBase) >= 4.5 &&
      contrastRatio(accentText, colors.surfaceGround) >= 4.5
    ) {
      break;
    }
  }

  const accentSoft = mixColors(colors.surfaceBase, accent, dark ? 0.16 : 0.1);
  return { accent, accentHover, accentText, accentSoft, onAccent };
}

/** [foreground, background, minimum] warned about in the editor, the ones in `tokens.test.ts`. */
export const CONTRAST_PAIRS: readonly (readonly [ThemeColor, ThemeColor, number])[] = [
  ['textPrimary', 'surfaceBase', 4.5],
  ['textPrimary', 'surfaceGround', 4.5],
  ['textPrimary', 'surfaceRaised', 4.5],
  ['textPrimary', 'surfaceOverlay', 4.5],
  ['textPrimary', 'surfaceSelected', 4.5],
  ['textPrimary', 'surfaceHover', 4.5],
  ['textSecondary', 'surfaceBase', 4.5],
  ['textSecondary', 'surfaceGround', 4.5],
  ['textSecondary', 'surfaceRaised', 4.5],
  ['textSecondary', 'surfaceOverlay', 4.5],
  ['textSecondary', 'surfaceHover', 4.5],
  ['textMuted', 'surfaceBase', 4.5],
  ['textMuted', 'surfaceGround', 4.5],
  ['textMuted', 'surfaceRaised', 4.5],
  ['textMuted', 'surfaceOverlay', 4.5],
  ['dangerText', 'surfaceBase', 4.5],
  ['dangerText', 'surfaceOverlay', 4.5],
  ['danger', 'surfaceBase', 3],
  ['accent', 'surfaceBase', 3],
  ['accent', 'surfaceGround', 3],
  ['accent', 'surfaceOverlay', 3],
  ['accentHover', 'surfaceBase', 3],
  ['accentHover', 'surfaceGround', 3],
  ['accentText', 'surfaceBase', 4.5],
  ['accentText', 'surfaceGround', 4.5],
  ['accentText', 'accentSoft', 4.5],
  ['textPrimary', 'accentSoft', 4.5],
  ['online', 'surfaceBase', 3],
  ['online', 'surfaceGround', 3],
  ['idle', 'surfaceBase', 3],
  ['dnd', 'surfaceBase', 3],
  ['success', 'surfaceBase', 3],
  ['borderStrong', 'surfaceGround', 3],
  ['borderStrong', 'surfaceOverlay', 3],
  ['onAccent', 'accent', 4.5],
  ['onAccent', 'accentHover', 4.5],
];

export interface ContrastWarning {
  readonly foreground: ThemeColor;
  readonly background: ThemeColor;
  readonly ratio: number;
  readonly minimum: number;
}

/** The pairs that don't reach their minimum, from worst to least bad. */
export function contrastWarnings(colors: ThemeColors): ContrastWarning[] {
  return CONTRAST_PAIRS.flatMap(([foreground, background, minContrast]): ContrastWarning[] => {
    const ratio = contrastRatio(colors[foreground], colors[background]);
    return Number(ratio.toFixed(2)) < minContrast
      ? [{ foreground, background, ratio, minimum: minContrast }]
      : [];
  }).sort((a, b) => a.ratio / a.minimum - b.ratio / b.minimum);
}

// --- To CSS variables -----------------------------------------------------------------

/** Font size and corner radius, in %, with their caps (settings, free). */
export const TEXT_SCALE = { min: 85, max: 130, step: 5, defaultValue: 100 } as const;
export const RADIUS_SCALE = { min: 0, max: 150, step: 25, defaultValue: 100 } as const;

export const textScaleSchema = z
  .int()
  .min(TEXT_SCALE.min)
  .max(TEXT_SCALE.max)
  .refine((v) => v % TEXT_SCALE.step === 0, { message: 'Invalid size.' });
export const radiusScaleSchema = z
  .int()
  .min(RADIUS_SCALE.min)
  .max(RADIUS_SCALE.max)
  .refine((v) => v % RADIUS_SCALE.step === 0, { message: 'Invalid radius.' });

/** `#rrggbbaa` to `rgb(r g b / a)`, which is how `tokens.css` writes it. */
function colorToCss(color: string): string {
  if (color.length === 7) return color;
  const { r, g, b } = rgb(color);
  const alpha = Number.parseInt(color.slice(7, 9), 16) / 255;
  return `rgb(${String(r)} ${String(g)} ${String(b)} / ${alpha.toFixed(3)})`;
}

/** A colour with transparency, for the veil over the background image. */
function withAlpha(color: string, alpha: number): string {
  const { r, g, b } = rgb(color);
  return `rgb(${String(r)} ${String(g)} ${String(b)} / ${alpha.toFixed(3)})`;
}

/** What gets applied: the theme, and on top what each person adjusts (free). */
export interface Appearance {
  readonly data: ThemeData | null;
  /** Your accent colour, above the theme's. */
  readonly accent: string | null;
  readonly textScale: number;
  readonly radiusScale: number;
}

/**
 * The CSS variables of an appearance, ready for `style.setProperty` on `<html>`. Without a
 * theme (`datos` null) only the ones that change something over `tokens.css` go: the accent,
 * if there is one, needs the colours of the Klang theme being viewed (`base`).
 *
 * Everything that comes out of here is a validated colour, a number or a `url("…")` of a URL
 * that passed `backgroundUrlSchema`: nothing the user types gets through as is.
 */
export function themeVariables(
  appearance: Appearance,
  base: ThemeBase,
): Readonly<Record<string, string>> {
  const variables: Record<string, string> = {};
  const data = appearance.data;
  const colors: ThemeColors = { ...(data?.colors ?? KLANG_COLORS[base]) };

  if (appearance.accent !== null && HEX6.test(appearance.accent)) {
    Object.assign(colors, deriveAccent(appearance.accent, data?.base ?? base, colors));
  }

  if (data !== null || appearance.accent !== null) {
    for (const key of THEME_COLORS) {
      variables[THEME_COLOR_VARIABLES[key]] = colorToCss(colors[key]);
    }
  }

  if (appearance.textScale !== TEXT_SCALE.defaultValue) {
    variables['--text-scale'] = String(appearance.textScale / 100);
  }
  if (appearance.radiusScale !== RADIUS_SCALE.defaultValue) {
    variables['--radius-scale'] = String(appearance.radiusScale / 100);
  }

  // The frame: the gradient instead of the flat colour, and the image under a veil made of
  // the same gradient (or of the frame colour) so its text can still be read.
  if (data?.gradient || data?.background) {
    const tones = data.gradient?.colors ?? [colors.surfaceGround];
    const angle = data.gradient?.angle ?? 180;
    const linear = (alpha: number): string =>
      tones.length === 1
        ? `linear-gradient(${withAlpha(tones[0] ?? '#000000', alpha)}, ${withAlpha(tones[0] ?? '#000000', alpha)})`
        : `linear-gradient(${String(angle)}deg, ${tones.map((t) => withAlpha(t, alpha)).join(', ')})`;

    if (data.background) {
      const veil = 1 - data.background.visibility / 100;
      variables['--frame-image'] = `${linear(veil)}, url("${data.background.url}")`;
      variables['--frame-blur'] = `${String(data.background.blur)}px`;
    } else {
      variables['--frame-image'] = linear(1);
    }
  }

  return variables;
}

/** An appearance's frame colour, the one that paints the desktop title bar. */
export function frameBackground(appearance: Appearance, base: ThemeBase): string {
  return (appearance.data?.colors ?? KLANG_COLORS[base]).surfaceGround;
}

// --- Theme links in a message ---

/** The path of a shared theme on the web (`/themes/:id`, docs/01). */
export const THEME_PATH = '/themes/';

/** How many theme cards are shown at most in a message, like invites. */
export const MAX_THEME_CARDS = 3;

function escapeForRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LINK_END = `(?=$|[\\s)\\]}>.,;:!?'"»])`;

/**
 * The themes linked in a message (`https://<host>/themes/<id>`), without repeats and in the
 * order they appear: each one is shown as a card, like invites. Only those of this same web
 * (`host`).
 */
export function themeLinksIn(text: string, host: string): string[] {
  if (!text.includes(THEME_PATH)) return [];
  const pattern = new RegExp(
    `https?://${escapeForRegex(host)}${THEME_PATH}(\\d{1,20})${LINK_END}`,
    'gi',
  );
  const ids: string[] = [];
  for (const found of text.matchAll(pattern)) {
    const id = found[1];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
    if (ids.length === MAX_THEME_CARDS) break;
  }
  return ids;
}

/** Whether the message is nothing but a theme link: then only the card is shown. */
export function isOnlyThemeLink(text: string, host: string): boolean {
  return new RegExp(`^https?://${escapeForRegex(host)}${THEME_PATH}\\d{1,20}$`, 'i').test(
    text.trim(),
  );
}

/**
 * Applying the appearance: the theme (Klang's, ours or people's), your accent, the font and
 * the corners (docs/08, themes).
 *
 * Applying is **changing CSS variables on `<html>`** and nothing more: no component repaints
 * because of a theme change, because they all read the tokens through CSS. What comes out of
 * here is built by `themeVariables` (@klang/shared) from validated data.
 *
 * What's applied is stored in the browser so that `public/appearance.js` sets it before the
 * first frame next time: without that, a light theme would open dark and change half a second
 * later.
 */
import {
  RADIUS_SCALE,
  TEXT_SCALE,
  themeDataSchema,
  hexFromInt,
  findKlangTheme,
  themeVariables,
  type Appearance,
  type ThemeBase,
  type ThemeData,
  type UpdateSettingsInput,
} from '@klang/shared';
import { useLayoutEffect, useSyncExternalStore } from 'react';
import { create } from 'zustand';

import type { UserSettings } from './session.js';
import { SIDEBAR_WIDTH_VARIABLE } from './sidebar-width.js';
import { useTheme } from './themes.js';

const KEY = 'klang:appearance';
const SYSTEM_DARK = '(prefers-color-scheme: dark)';

/** What takes the app back to factory settings (and what `?theme=default` asks for). */
export const KLANG_APPEARANCE = {
  themePreset: null,
  themeId: null,
  uiAccent: null,
  fontScale: TEXT_SCALE.defaultValue,
  cornerRadius: RADIUS_SCALE.defaultValue,
} as const satisfies UpdateSettingsInput;

// --- What's set on <html> ---

/**
 * The variables set now: the startup ones (appearance.js) count as set. Not the channel
 * column's width, which appearance.js also sets before painting but isn't an appearance's
 * (lib/sidebar-width.ts): counted here, the first theme applied removed it, and the column
 * went back to its usual width.
 */
let applied = new Set<string>(
  typeof document === 'undefined'
    ? []
    : Array.from(document.documentElement.style).filter(
        (name) => name.startsWith('--') && name !== SIDEBAR_WIDTH_VARIABLE,
      ),
);

/** Puts an appearance on `<html>`, removing what was left over from the previous one. */
export function applyAppearance(
  base: ThemeBase,
  variables: Readonly<Record<string, string>>,
): void {
  const root = document.documentElement;
  if (root.dataset['theme'] !== base) root.dataset['theme'] = base;
  for (const name of applied) {
    if (!(name in variables)) root.style.removeProperty(name);
  }
  for (const [name, value] of Object.entries(variables)) {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  }
  applied = new Set(Object.keys(variables));
}

/** For the next startup. A null `base` means "the system's": appearance.js resolves it. */
function remember(base: ThemeBase | null, variables: Readonly<Record<string, string>>): void {
  try {
    if (base === 'dark' && Object.keys(variables).length === 0) {
      window.localStorage.removeItem(KEY);
    } else {
      window.localStorage.setItem(KEY, JSON.stringify({ v: 1, base, variables }));
    }
  } catch {
    // Without storage, next time it flickers once. Nothing more.
  }
}

// --- The preview ---

/**
 * An appearance shown without saving it: the theme editor while you change a color, the font
 * while you drag, "Try it" on a shared theme. While there's one, it wins over the settings'
 * one; when it's removed, the usual one comes back by itself.
 */
export interface AppearancePreview {
  /** The theme being tried; `undefined`, the settings' one. */
  readonly data?: ThemeData | null;
  /** The rest being tried; whatever is missing (`undefined`), the settings' value. */
  readonly accent?: string | null;
  readonly textScale?: number;
  readonly radiusScale?: number;
}

export const useAppearancePreview = create<{ readonly preview: AppearancePreview | null }>(() => ({
  preview: null,
}));

export function previewAppearance(preview: AppearancePreview | null): void {
  useAppearancePreview.setState({ preview });
}

// --- The system mode ---

function subscribeToSystem(notify: () => void): () => void {
  const media = window.matchMedia(SYSTEM_DARK);
  media.addEventListener('change', notify);
  return () => {
    media.removeEventListener('change', notify);
  };
}

function systemDark(): boolean {
  return window.matchMedia(SYSTEM_DARK).matches;
}

/** The system's light or dark, following it if it changes with the app open. */
export function useSystemDark(): boolean {
  return useSyncExternalStore(subscribeToSystem, systemDark);
}

// --- The emergency exit ---

/**
 * `?theme=default` in the address: it goes back to Klang's appearance even if a theme has
 * left the app unreadable (docs/09, themes). appearance.js hasn't set anything; here it's
 * saved to the account and the parameter is removed.
 */
let reset =
  typeof window !== 'undefined' && /[?&]theme=default(?:&|$)/.test(window.location.search);

function removeParameter(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('theme');
  window.history.replaceState(window.history.state, '', url);
}

// --- What's applied ---

/** A settings' theme: ours by its id, or the people's one already at hand. */
export function themeDataFromSettings(
  settings: Pick<UserSettings, 'themePreset' | 'themeId'>,
  fromPeople: ThemeData | null | undefined,
): ThemeData | null | undefined {
  if (settings.themePreset !== null) return findKlangTheme(settings.themePreset)?.data ?? null;
  if (settings.themeId !== null) return fromPeople;
  return null;
}

export function appearanceFromSettings(
  settings: Pick<UserSettings, 'uiAccent' | 'fontScale' | 'cornerRadius'>,
  data: ThemeData | null,
): Appearance {
  return {
    data,
    accent: settings.uiAccent === null ? null : hexFromInt(settings.uiAccent),
    textScale: settings.fontScale,
    radiusScale: settings.cornerRadius,
  };
}

/** What has to be set: the base, the variables and how to remember it (`null`, the system's). */
interface Computed {
  readonly base: ThemeBase;
  readonly variables: Readonly<Record<string, string>>;
  /** `false`: it's a preview and isn't remembered. */
  readonly rememberAs: ThemeBase | null | false;
}

/**
 * The appearance of some settings with their preview on top. `null` while it isn't known
 * (without settings, or with a people's theme that hasn't arrived yet): nothing is touched.
 */
export function computeAppearance(
  settings: UserSettings,
  systemIsDark: boolean,
  preview: AppearancePreview | null,
  fromPeople: ThemeData | null | undefined,
): Computed | null {
  const mode = settings.theme;
  const savedData = themeDataFromSettings(settings, fromPeople);
  if (savedData === undefined && preview?.data === undefined) return null;

  const saved = appearanceFromSettings(settings, savedData ?? null);
  const appearance: Appearance = preview
    ? {
        data: preview.data === undefined ? saved.data : preview.data,
        accent: preview.accent === undefined ? saved.accent : preview.accent,
        textScale: preview.textScale ?? saved.textScale,
        radiusScale: preview.radiusScale ?? saved.radiusScale,
      }
    : saved;

  const byMode: ThemeBase = mode === 'system' ? (systemIsDark ? 'dark' : 'light') : mode;
  const base = appearance.data?.base ?? byMode;
  const followsSystem = mode === 'system' && appearance.data === null;
  return {
    base,
    variables: themeVariables(appearance, base),
    rememberAs: preview ? false : followsSystem ? null : base,
  };
}

/**
 * Applies your settings' appearance (or the preview, if there is one). It goes in the shell,
 * once. Without settings yet it touches nothing: what appearance.js set stays, which is
 * exactly the last one you had.
 */
export function useAppearance(
  settings: UserSettings | undefined,
  save: (patch: UpdateSettingsInput) => void,
): void {
  const dark = useSystemDark();
  const preview = useAppearancePreview((s) => s.preview);
  const fromPeople = useTheme(settings?.themeId ?? null);

  // A people's theme that can't be read (deleted, or you no longer have it) is Klang's; while
  // it arrives, `undefined`: the one appearance.js set stays.
  const theirs = fromPeople.isError ? null : themeDataSchema.safeParse(fromPeople.data?.data).data;
  const computed = settings
    ? computeAppearance(
        reset ? { ...settings, ...KLANG_APPEARANCE } : settings,
        dark,
        preview,
        theirs,
      )
    : null;
  // By content: a new object on each render isn't a new theme.
  const key = computed === null ? null : JSON.stringify(computed);

  useLayoutEffect(() => {
    if (computed === null) return;
    applyAppearance(computed.base, computed.variables);
    if (computed.rememberAs !== false) remember(computed.rememberAs, computed.variables);
    // Only `key`: `computed` is this same render's, and it changes when it does.
  }, [key]);

  // The emergency exit, once: to the account, and the parameter out of the address.
  useLayoutEffect(() => {
    if (!reset || !settings) return;
    reset = false;
    removeParameter();
    save(KLANG_APPEARANCE);
  }, [settings, save]);
}

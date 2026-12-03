import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  KLANG_COLORS,
  THEME_COLORS,
  KLANG_THEMES,
  THEME_COLOR_VARIABLES,
  type UserSettingsPayload,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { KLANG_APPEARANCE, computeAppearance } from './appearance.js';

type Computed = NonNullable<ReturnType<typeof computeAppearance>>;
/** A computed appearance (or part of it), typed so that renaming its fields follows here too. */
const computed = (expected: Partial<Computed>) => expected;

const css = readFileSync(
  fileURLToPath(new URL('../../../../packages/ui/src/tokens.css', import.meta.url)),
  'utf8',
);

/** The `#rrggbb` values of a tokens.css block. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  const text = css.slice(start, css.indexOf('}', start));
  const tokens: Record<string, string> = {};
  for (const [, name, value] of text.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6});/g)) {
    if (name && value) tokens[name] = value;
  }
  return tokens;
}

const SETTINGS: UserSettingsPayload = {
  userId: '1',
  theme: 'dark',
  density: 'cozy',
  locale: null,
  inputDeviceId: null,
  outputDeviceId: null,
  inputVolume: 100,
  outputVolume: 100,
  pttEnabled: false,
  pttKeybind: null,
  noiseSuppression: true,
  developerMode: false,
  showActivity: true,
  showRecentGames: true,
  showInServerStats: true,
  directMessagesFrom: 'everyone',
  friendRequestsFrom: 'everyone',
  messageRequests: true,
  presenceAudience: 'everyone',
  showMutuals: true,
  notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
  ...KLANG_APPEARANCE,
};

describe('KLANG_COLORS', () => {
  it.each([
    ['dark', ":root,\n[data-theme='dark']"],
    ['light', "[data-theme='light']"],
  ] as const)('is the same copy as tokens.css (%s)', (base, selector) => {
    const tokens = block(selector);
    for (const key of THEME_COLORS) {
      if (key === 'border') continue; // in tokens.css it goes as rgb() with transparency
      expect(KLANG_COLORS[base][key], key).toBe(tokens[THEME_COLOR_VARIABLES[key]]);
    }
  });
});

describe('computeAppearance', () => {
  it('Klang’s without changes sets nothing; with "the system’s" it is remembered as such', () => {
    expect(computeAppearance(SETTINGS, true, null, undefined)).toEqual(
      computed({ base: 'dark', variables: {}, rememberAs: 'dark' }),
    );
    const system = computeAppearance({ ...SETTINGS, theme: 'system' }, false, null, undefined);
    expect(system).toMatchObject(computed({ base: 'light', rememberAs: null }));
  });

  it('one of ours sets its base and its colors', () => {
    const sand = computeAppearance({ ...SETTINGS, themePreset: 'sand' }, true, null, undefined);
    expect(sand?.base).toBe('light');
    expect(sand?.variables['--surface-ground']).toBe(
      KLANG_THEMES.find((t) => t.id === 'sand')?.data.colors.surfaceGround,
    );
  });

  it('a people’s one that has not arrived yet touches nothing (the startup one stays)', () => {
    expect(computeAppearance({ ...SETTINGS, themeId: '5' }, true, null, undefined)).toBeNull();
    // If it can't be read (deleted), Klang's.
    expect(computeAppearance({ ...SETTINGS, themeId: '5' }, true, null, null)?.variables).toEqual(
      {},
    );
  });

  it('the preview wins and is not remembered; what it does not try, from the settings', () => {
    const trying = computeAppearance(
      { ...SETTINGS, fontScale: 120 },
      true,
      { radiusScale: 0 },
      undefined,
    );
    expect(trying).toMatchObject(computed({ rememberAs: false }));
    expect(trying?.variables).toMatchObject({ '--text-scale': '1.2', '--radius-scale': '0' });
  });
});

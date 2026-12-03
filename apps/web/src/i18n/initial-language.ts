/**
 * The language the first screen is painted in, decided **before** painting and without
 * waiting for anything: that way there's no frame in one language and the next in another.
 *
 * 1. The one the account chose, which is noted in this browser every time the settings
 *    arrive (`rememberLanguageChoice`). It's a copy: the truth is `user_settings.locale`, and
 *    if it says something else when it arrives (you changed it elsewhere), it changes then.
 * 2. If it didn't choose one ("Same as device") or we don't know who you are yet, the
 *    device's: `app.getLocale()` on desktop and `navigator.languages` on the web.
 *
 * It doesn't import i18next: startup reads it, before anything else is loaded.
 */
import { pickLanguage, isLanguage, platform, type Language } from '@klang/shared';

import { readItem } from '../lib/stored-item.js';

const KEY = 'klang:language';

/** What the account chose, or `null` if it follows the device (or we never knew). */
export function rememberedLanguageChoice(): Language | null {
  try {
    const stored = readItem(localStorage, KEY);
    return isLanguage(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Notes the account's choice for the next startup (`null`: the device). */
export function rememberLanguageChoice(choice: Language | null): void {
  try {
    if (choice) localStorage.setItem(KEY, choice);
    else localStorage.removeItem(KEY);
  } catch {
    // Without storage, the next startup follows the device until the settings arrive.
    // Nothing more.
  }
}

/** The device's languages, in order of preference. */
export function deviceLanguages(): string[] {
  const fromSystem = platform.desktop()?.systemLanguage;
  const fromBrowser =
    typeof navigator === 'undefined'
      ? []
      : navigator.languages.length > 0
        ? [...navigator.languages]
        : [navigator.language];
  return fromSystem ? [fromSystem, ...fromBrowser] : fromBrowser;
}

export function deviceLanguage(): Language {
  return pickLanguage(deviceLanguages());
}

/** The first screen's. */
export function initialLanguage(): Language {
  return rememberedLanguageChoice() ?? deviceLanguage();
}

/**
 * The language the panel is painted in, decided **before** painting (docs/01, languages):
 *
 * 1. The one chosen in this browser with the panel's selector (`klang:language`, on the
 *    panel's own origin: it isn't the app's).
 * 2. If none was chosen, the browser's, if it's one of ours; if not, English
 *    (`DEFAULT_LANGUAGE`), as in the web.
 *
 * It doesn't import i18next: startup reads it before anything else is loaded.
 */
import { isLanguage, pickLanguage, type Language } from '@klang/shared';

const KEY = 'klang:language';

/** What was chosen in this browser, or `null` if it follows the browser (or storage fails). */
export function rememberedLanguageChoice(): Language | null {
  try {
    const stored = localStorage.getItem(KEY);
    return isLanguage(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Notes the choice for the next time the panel opens in this browser. */
export function rememberLanguageChoice(language: Language): void {
  try {
    localStorage.setItem(KEY, language);
  } catch {
    // Without storage, the next time follows the browser. Nothing more.
  }
}

/** The browser's language, if it's one of ours; if not, English. */
export function browserLanguage(): Language {
  if (typeof navigator === 'undefined') return pickLanguage([]);
  return pickLanguage(
    navigator.languages.length > 0 ? [...navigator.languages] : [navigator.language],
  );
}

export function initialLanguage(): Language {
  return rememberedLanguageChoice() ?? browserLanguage();
}

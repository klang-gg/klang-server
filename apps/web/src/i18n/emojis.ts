/**
 * The emoji data (names and words to search them by) in the app's language. The app serves
 * it itself from `/emojibase/<language>/` (vite.config.ts, `emojiData`).
 * Emojibase has no Turkish: there it searches in English, which is the most useful next.
 */
import type { Language } from '@klang/shared';

export const EMOJIBASE_LOCALES = {
  es: 'es',
  en: 'en',
  'pt-BR': 'pt',
  fr: 'fr',
  de: 'de',
  it: 'it',
  ru: 'ru',
  ja: 'ja',
  tr: 'en',
  pl: 'pl',
} as const satisfies Record<Language, string>;

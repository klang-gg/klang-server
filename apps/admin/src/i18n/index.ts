/**
 * The panel's translations (docs/01, languages): i18next with react-i18next, like the web,
 * in the same ten languages and with English by default.
 *
 * - One JSON file per language and namespace (`locales/<language>/<namespace>.json`).
 *   English is the source: texts are written in it first, its keys are the ones that exist
 *   (i18next.d.ts) and translations.test.ts checks that the other nine have the same ones.
 * - Only the active language is downloaded, as a separate chunk, and the panel doesn't paint
 *   until it has it (main.tsx): there's no frame with the keys or in another language.
 *   English, the fallback, comes after painting if it isn't the active one.
 * - The document follows the language: its `lang` and its `<title>`.
 *
 * Components translate with `useTranslation('<namespace>')`. What isn't React (the API
 * errors, lib/api.ts) uses `translate`, which reads the language at the moment it's called.
 */
import { DEFAULT_LANGUAGE, LANGUAGES, type Language } from '@klang/shared';
import i18next, { type TFunction } from 'i18next';
import { initReactI18next } from 'react-i18next';

import { initialLanguage, rememberLanguageChoice } from './initial-language.js';
import { NAMESPACES, type Namespace } from './namespaces.js';

/** One chunk per language, with all its namespaces. */
const LOADERS: Record<Language, () => Promise<{ default: Record<Namespace, object> }>> = {
  es: () => import('./locales/es/index.js'),
  en: () => import('./locales/en/index.js'),
  'pt-BR': () => import('./locales/pt-BR/index.js'),
  fr: () => import('./locales/fr/index.js'),
  de: () => import('./locales/de/index.js'),
  it: () => import('./locales/it/index.js'),
  ru: () => import('./locales/ru/index.js'),
  ja: () => import('./locales/ja/index.js'),
  tr: () => import('./locales/tr/index.js'),
  pl: () => import('./locales/pl/index.js'),
};

const loaded = new Map<Language, Promise<void>>();

function load(language: Language): Promise<void> {
  let loading = loaded.get(language);
  if (!loading) {
    loading = LOADERS[language]().then(({ default: resources }) => {
      for (const ns of NAMESPACES) {
        i18next.addResourceBundle(language, ns, resources[ns], true, true);
      }
    });
    // If it fails (no network when switching language), it can be retried.
    loading.catch(() => loaded.delete(language));
    loaded.set(language, loading);
  }
  return loading;
}

function markDocument(): void {
  document.documentElement.lang = activeLanguage();
  document.title = i18next.t('common:documentTitle');
}

const initial = initialLanguage();

void i18next.use(initReactI18next).init({
  lng: initial,
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: LANGUAGES,
  // `pt-BR` is a whole language, not a variant of the `pt` we don't have.
  load: 'currentOnly',
  ns: NAMESPACES,
  defaultNS: 'common',
  // Resources arrive separately (`load`): without this i18next would consider them empty.
  partialBundledLanguages: true,
  resources: {},
  initAsync: false,
  returnNull: false,
  // React already escapes what it paints: escaping here would do it twice ("&amp;").
  interpolation: { escapeValue: false },
  react: { useSuspense: false, transSupportBasicHtmlNodes: false },
});

/** Resolves when the first screen's language is ready: then the panel paints. */
export const languageReady: Promise<void> = load(initial)
  .catch(() =>
    // Without the chunk (the network just dropped), better English than nothing.
    load(DEFAULT_LANGUAGE).then(() => i18next.changeLanguage(DEFAULT_LANGUAGE)),
  )
  .then(() => {
    markDocument();
    if (activeLanguage() !== DEFAULT_LANGUAGE) {
      // The fallback, once it no longer competes with the first screen.
      setTimeout(() => {
        void load(DEFAULT_LANGUAGE).catch(() => undefined);
      }, 2000);
    }
  });

export function activeLanguage(): Language {
  return (i18next.resolvedLanguage ?? i18next.language) as Language;
}

/**
 * Changes the panel's language at once and notes it in this browser. If it isn't downloaded,
 * it's downloaded first: meanwhile, the previous one stays.
 */
export async function switchLanguage(language: Language): Promise<void> {
  rememberLanguageChoice(language);
  if (language === activeLanguage()) return;
  await load(language);
  await i18next.changeLanguage(language);
  markDocument();
}

/**
 * For what isn't React (and helpers called while rendering): translates in the current
 * language, with the namespace in the key (`'reports:queue.title'`).
 */
export const translate = i18next.t.bind(i18next) as TFunction<typeof NAMESPACES>;

export { i18next };

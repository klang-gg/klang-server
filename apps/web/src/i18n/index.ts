/**
 * The web's translations (docs/00, languages): i18next with react-i18next.
 *
 * - One JSON file per language and namespace (`locales/<language>/<namespace>.json`). English
 *   is the source (`SOURCE_LANGUAGE`): texts are written in it first, its keys are the ones
 *   that exist (i18next.d.ts), and one that isn't there doesn't compile.
 * - Only the active language is downloaded: each one is a separate chunk, and the download
 *   goes out as soon as this module is evaluated, which startup imports first (main.tsx), at
 *   the same time as the first screen's requests. React doesn't paint until it has it, so
 *   there's no frame with the keys or in another language.
 * - The fallback is English (`DEFAULT_LANGUAGE`), and it's downloaded after painting if
 *   it isn't the active one: it doesn't compete with the first screen. It would only be
 *   needed if a translation were missing something, and the translations test
 *   (translations.test.ts) doesn't let anything be missing.
 *
 * Components translate with `useTranslation('<namespace>')`, which repaints them when the
 * language changes. What isn't React (notifications, errors) uses `traducir`, and reads the
 * language at the moment it's called.
 */
import { LANGUAGES, DEFAULT_LANGUAGE, platform, type Language } from '@klang/shared';
import i18next, { type TFunction } from 'i18next';
import { initReactI18next } from 'react-i18next';

import { initialLanguage } from './initial-language.js';
import { NAMESPACES, type Namespace } from './namespaces.js';

// Star re-exports (not named ones) so renaming a declaration also renames what importers use.
export * from './initial-language.js';
export * from './namespaces.js';

/** One chunk per language, with all its namespaces: what's seen on the first screen. */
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
      for (const ns of NAMESPACES)
        i18next.addResourceBundle(language, ns, resources[ns], true, true);
    });
    // If it fails (no network when switching language), it can be retried.
    loading.catch(() => loaded.delete(language));
    loaded.set(language, loading);
  }
  return loading;
}

function markDocument(language: Language): void {
  // Logic tests run in Node, without a document, and loading the language may finish
  // after them.
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language;
  // The desktop app paints its tray and its next loading screen in the same language.
  platform.desktop()?.setLanguage?.(language);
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
  // `Trans` only turns into elements the tags it's given (`components`): no loose
  // `<strong>` or `<br>`. That way a name someone writes with tags is painted as text,
  // not as markup.
  react: { useSuspense: false, transSupportBasicHtmlNodes: false },
});

/** Resolves when the first screen's language is ready: then it paints. */
export const languageReady: Promise<void> = load(initial).then(
  () => {
    markDocument(initial);
  },
  // Without the chunk (the network just dropped), better English than nothing.
  () =>
    load(DEFAULT_LANGUAGE).then(() =>
      i18next.changeLanguage(DEFAULT_LANGUAGE).then(() => undefined),
    ),
);

/** The fallback, once it no longer competes with the first screen. */
export function loadFallbackLanguage(): void {
  if (activeLanguage() === DEFAULT_LANGUAGE) return;
  const request = (): void => {
    void load(DEFAULT_LANGUAGE).catch(() => undefined);
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(request, { timeout: 5000 });
  else setTimeout(request, 2000);
}

export function activeLanguage(): Language {
  return (i18next.resolvedLanguage ?? i18next.language) as Language;
}

/**
 * Changes the whole app's language at once. If it isn't downloaded, it's downloaded
 * first: meanwhile, the previous one stays (there's no instant with the keys).
 */
export async function switchLanguage(language: Language): Promise<void> {
  if (language === i18next.language) return;
  await load(language);
  await i18next.changeLanguage(language);
  markDocument(language);
}

/** For what isn't React: translates in the current language. */
export const translate: TFunction = i18next.t.bind(i18next);

export { i18next };

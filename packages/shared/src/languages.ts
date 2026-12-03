/**
 * Klang's languages (docs/00, languages). A single list for the web, the desktop app, the
 * API (emails, payment) and the landing page: if one is added, it's added here and in its texts.
 *
 * English plays two roles (docs/01, languages):
 * - It's the **source** language (since 0.0.21; Spanish before): texts are written in it
 *   first and the other nine are translated from it, and the translation keys and their
 *   types come from it.
 * - It's the **default** language: the fallback if a translation were missing something,
 *   the one for a device that speaks none of ours, the landing page's at `/` and the one
 *   for what the server creates or says without knowing to whom.
 */
import { z } from 'zod';

export const LANGUAGES = ['es', 'en', 'pt-BR', 'fr', 'de', 'it', 'ru', 'ja', 'tr', 'pl'] as const;

export type Language = (typeof LANGUAGES)[number];

/** The one texts are written in first and translated from, and the one keys come from. */
export const SOURCE_LANGUAGE: Language = 'en';

/**
 * The one for whoever hasn't chosen a language and whose device speaks none of ours (a
 * browser in Korean or Dutch), and the translations' fallback: to someone whose language
 * we don't know, English serves better than any other.
 */
export const DEFAULT_LANGUAGE: Language = 'en';

export const languageSchema = z.enum(LANGUAGES);

/** Each language in its own name, as its speakers would look for it. */
export const LANGUAGE_NAMES: Record<Language, string> = {
  es: 'Español',
  en: 'English',
  'pt-BR': 'Português (Brasil)',
  fr: 'Français',
  de: 'Deutsch',
  it: 'Italiano',
  ru: 'Русский',
  ja: '日本語',
  tr: 'Türkçe',
  pl: 'Polski',
};

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

/**
 * Ours that matches any BCP 47 tag (`en-GB`, `pt-PT`, `es-419`, `ja-JP`), or `null` if it's
 * none. Portugal's Portuguese gets Brazil's: better than any other on the list.
 */
export function languageFromTag(tag: string): Language | null {
  const clean = tag.trim().replace('_', '-');
  if (clean === '') return null;
  const exact = LANGUAGES.find((lang) => lang.toLowerCase() === clean.toLowerCase());
  if (exact) return exact;
  const base = clean.split('-')[0]?.toLowerCase();
  return LANGUAGES.find((lang) => lang.split('-')[0] === base) ?? null;
}

/** The first of the preferred ones that we have; if there's none, `DEFAULT_LANGUAGE`. */
export function pickLanguage(preferred: readonly string[]): Language {
  for (const tag of preferred) {
    const lang = languageFromTag(tag);
    if (lang) return lang;
  }
  return DEFAULT_LANGUAGE;
}

/**
 * The tags of an `Accept-Language` header (`es-ES,es;q=0.9,en;q=0.8`), in order of
 * preference. The API uses it when the account hasn't chosen a language: the browser (and
 * Electron, with the system's) says the device's.
 */
export function acceptLanguageTags(header: string | null | undefined): string[] {
  if (!header) return [];
  return header
    .split(',')
    .map((part, order) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find(Boolean);
      return { tag: tag.trim(), weight: q === undefined ? 1 : Number(q), order };
    })
    .filter(({ tag, weight }) => tag !== '' && tag !== '*' && weight > 0)
    .sort((a, b) => b.weight - a.weight || a.order - b.order)
    .map(({ tag }) => tag);
}

/**
 * The language to speak to an account in from the server (emails, payment): the one it
 * chose, and if it follows the device, the one the request says.
 */
export function accountLanguage(
  chosen: string | null | undefined,
  acceptLanguage: string | null | undefined,
): Language {
  if (isLanguage(chosen)) return chosen;
  return pickLanguage(acceptLanguageTags(acceptLanguage));
}

/**
 * The languages of Stripe's Checkout (Klang 0.0.29; a Checkout session's `locale`, from the
 * SDK's list). Stripe has all ten: Brazilian Portuguese is `pt-BR`, not `pt` (Portugal's).
 */
export const STRIPE_LOCALES = {
  es: 'es',
  en: 'en',
  'pt-BR': 'pt-BR',
  fr: 'fr',
  de: 'de',
  it: 'it',
  ru: 'ru',
  ja: 'ja',
  tr: 'tr',
  pl: 'pl',
} as const satisfies Record<Language, string>;

/**
 * The languages Stripe writes a customer's emails, receipts and invoice PDFs in (Klang 0.0.30;
 * Stripe's "Supported languages" of Invoicing, by code). A customer's `preferred_locales` takes
 * these; Stripe sends anything else in English.
 */
const STRIPE_EMAIL_LOCALES: ReadonlySet<string> = new Set(
  'bg cs da de el en en-GB es es-419 et fi fil fr fr-CA hr hu id it ja ko lt lv ms mt nb nl pl pt pt-BR ro ru sk sl sv th tr vi zh zh-HK zh-TW'.split(
    ' ',
  ),
);

/**
 * The `preferred_locales` of a person's Stripe customer (Klang 0.0.30, docs/06): their language
 * for Stripe's receipts, invoices and credit notes. Stripe has all ten; one it didn't have would
 * go in English, as Stripe does by default.
 */
export function stripeCustomerLocales(language: Language): string[] {
  const locale = STRIPE_LOCALES[language];
  return [STRIPE_EMAIL_LOCALES.has(locale) ? locale : 'en'];
}

/** GIF searches (KLIPY) in the searcher's language: the results change. */
export const KLIPY_LOCALES: Record<Language, string> = {
  es: 'es_ES',
  en: 'en_US',
  'pt-BR': 'pt_BR',
  fr: 'fr_FR',
  de: 'de_DE',
  it: 'it_IT',
  ru: 'ru_RU',
  ja: 'ja_JP',
  tr: 'tr_TR',
  pl: 'pl_PL',
};

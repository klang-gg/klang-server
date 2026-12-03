import { describe, expect, it } from 'vitest';

import {
  LANGUAGES,
  DEFAULT_LANGUAGE,
  pickLanguage,
  languageFromTag,
  accountLanguage,
  acceptLanguageTags,
  STRIPE_LOCALES,
  stripeCustomerLocales,
} from './languages.js';
import { formatPrice, CURRENCY } from './subscriptions.js';

describe('languageFromTag', () => {
  it('recognises ours as they are and with their region', () => {
    for (const lang of LANGUAGES) expect(languageFromTag(lang)).toBe(lang);
    expect(languageFromTag('en-GB')).toBe('en');
    expect(languageFromTag('es-419')).toBe('es');
    expect(languageFromTag('ja-JP')).toBe('ja');
    expect(languageFromTag('pt_BR')).toBe('pt-BR');
    expect(languageFromTag('pt-br')).toBe('pt-BR');
  });

  it("Portugal's Portuguese gets Brazil's", () => {
    expect(languageFromTag('pt-PT')).toBe('pt-BR');
    expect(languageFromTag('pt')).toBe('pt-BR');
  });

  it('what we do not have is none', () => {
    expect(languageFromTag('zh-CN')).toBeNull();
    expect(languageFromTag('')).toBeNull();
  });
});

describe('pickLanguage', () => {
  it('keeps the first one we have', () => {
    expect(pickLanguage(['nl-NL', 'de-DE', 'en'])).toBe('de');
  });

  it('with none, English, the default language', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect(pickLanguage(['zh-CN', 'ko-KR'])).toBe(DEFAULT_LANGUAGE);
    expect(pickLanguage([])).toBe(DEFAULT_LANGUAGE);
  });
});

describe('acceptLanguageTags', () => {
  it('sorts by weight and keeps the order on equal weight', () => {
    expect(acceptLanguageTags('fr;q=0.5, de, en;q=0.8, *;q=0.1')).toEqual(['de', 'en', 'fr']);
    expect(acceptLanguageTags(undefined)).toEqual([]);
  });
});

describe('accountLanguage', () => {
  it('the chosen one wins; if it follows the device, the request', () => {
    expect(accountLanguage('ru', 'de-DE')).toBe('ru');
    expect(accountLanguage(null, 'pl-PL,pl;q=0.9')).toBe('pl');
    expect(accountLanguage(null, null)).toBe(DEFAULT_LANGUAGE);
  });
});

/** Stripe Checkout's locales (the SDK's `Checkout.SessionCreateParams.Locale`, API 2026-11-18). */
const STRIPE_CHECKOUT_LOCALES = new Set(
  'auto bg cs da de el en en-GB es es-419 et fi fil fr fr-CA hi-IN hr hu id it ja ko lt lv ms mt nb nl pl pt pt-BR ro ru sk sl sv th tr vi zh zh-HK zh-TW'.split(
    ' ',
  ),
);

describe('STRIPE_LOCALES', () => {
  it('every language has its own Checkout language, Brazilian Portuguese included', () => {
    for (const language of LANGUAGES) {
      expect(STRIPE_CHECKOUT_LOCALES.has(STRIPE_LOCALES[language])).toBe(true);
    }
    expect(STRIPE_LOCALES['pt-BR']).toBe('pt-BR');
    expect(STRIPE_LOCALES.ru).toBe('ru');
  });
});

describe('stripeCustomerLocales', () => {
  it('gives each language its own receipts and invoices, the Brazilian Portuguese of Brazil', () => {
    expect(LANGUAGES.map((language) => stripeCustomerLocales(language))).toEqual([
      ['es'],
      ['en'],
      ['pt-BR'],
      ['fr'],
      ['de'],
      ['it'],
      ['ru'],
      ['ja'],
      ['tr'],
      ['pl'],
    ]);
  });
});

describe('formatPrice', () => {
  it('in each language as it is written there', () => {
    // Intl separates the number and the symbol with a non-breaking space.
    const clean = (text: string) => text.replace(/\s/g, ' ');
    expect(clean(formatPrice(499))).toBe('4,99 US$');
    expect(clean(formatPrice(499, 'en'))).toBe('$4.99');
    expect(clean(formatPrice(1199, 'fr'))).toBe('11,99 $US');
    expect(clean(formatPrice(500, 'es'))).toBe('5,00 US$');
    expect(clean(formatPrice(499, 'pt-BR'))).toBe('US$ 4,99');
  });

  it('in another currency if given: the sandbox orders in euros', () => {
    const clean = (text: string) => text.replace(/\s/g, ' ');
    expect(clean(formatPrice(499, 'es-ES', 'eur'))).toBe('4,99 €');
    expect(CURRENCY).toBe('USD');
  });
});

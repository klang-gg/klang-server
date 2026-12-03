/**
 * Global username, unique and without a discriminator (docs/00-alcance.md).
 *
 * It's compared case-insensitively: in Postgres the column is `citext`, and here it's
 * normalised to lower case before validating or comparing. It lives in `shared` because
 * the client and the server have to apply exactly the same rule.
 */
import { z } from 'zod';

import type { Language } from './languages.js';

export const USERNAME_MIN_LENGTH = 2;
export const USERNAME_MAX_LENGTH = 32;

/** `[a-z0-9._-]{2,32}`, already normalised to lower case. */
export const USERNAME_PATTERN = /^[a-z0-9._-]{2,32}$/;

/**
 * Prefix of the usernames generated automatically for anonymous accounts. In English, the
 * default language: everyone who talks to that account sees it, whatever they speak.
 *
 * The ones born with the old one (`invitado-…`) stay that way (docs/02, `users`): people add
 * you as a friend and look you up by your username, and changing it behind your back would
 * leave whoever noted it down looking for someone who no longer exists. Besides, on
 * registering each one picks their own, so the old one dies out on its own.
 */
export const ANONYMOUS_USERNAME_PREFIX = 'guest-';

/**
 * The display name an anonymous account is born with, in the language of whoever creates it
 * (its request's). They change it whenever they want, like anyone.
 */
export const GUEST_DISPLAY_NAMES: Record<Language, string> = {
  es: 'Invitado',
  en: 'Guest',
  'pt-BR': 'Convidado',
  fr: 'Invité',
  de: 'Gast',
  it: 'Ospite',
  ru: 'Гость',
  ja: 'ゲスト',
  tr: 'Misafir',
  pl: 'Gość',
};

/** No vowels or characters that get mixed up with each other (0/o, 1/l, etc.). */
const UNAMBIGUOUS_ALPHABET = '23456789bcdfghjkmnpqrstvwxz';

export function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidUsername(value: string): boolean {
  return USERNAME_PATTERN.test(value);
}

/**
 * Username for a freshly created anonymous account. It doesn't try to be unique on its
 * own: whoever inserts retries if the unique index rejects it.
 */
export function generateAnonymousUsername(randomBytes: Uint8Array): string {
  let suffix = '';
  for (const byte of randomBytes) {
    suffix += UNAMBIGUOUS_ALPHABET.charAt(byte % UNAMBIGUOUS_ALPHABET.length);
  }
  return `${ANONYMOUS_USERNAME_PREFIX}${suffix}`;
}

export const usernameSchema = z
  .string()
  .transform(normalizeUsername)
  .refine((value) => value.length >= USERNAME_MIN_LENGTH, {
    message: `The username needs at least ${String(USERNAME_MIN_LENGTH)} characters.`,
  })
  .refine((value) => value.length <= USERNAME_MAX_LENGTH, {
    message: `The username can’t be longer than ${String(USERNAME_MAX_LENGTH)} characters.`,
  })
  .refine(isValidUsername, {
    message: 'Use only letters, numbers, periods, hyphens and underscores.',
  });

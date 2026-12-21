import { deviceId } from '@klang/client/device';
import { DEVICE_HEADER, SIGNUP_BLOCKED_ERROR } from '@klang/shared';
import { anonymousClient, twoFactorClient, usernameClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/react';

import { signUpBlockedText } from '../i18n/errors.js';
import { translate } from '../i18n/index.js';

import { API_URL } from './env.js';

/**
 * Better Auth client. `credentials: 'include'` isn't optional: the session goes in an
 * HttpOnly cookie and the API lives on a different origin from the web client.
 */
export const authClient = createAuthClient({
  baseURL: API_URL,
  fetchOptions: {
    credentials: 'include',
    // The device mark (docs/02, sessions): the API notes it in the session when creating
    // the account and when signing in, and doesn't let accounts be created from a blocked one.
    onRequest: (context) => {
      context.headers.set(DEVICE_HEADER, deviceId());
    },
  },
  // Two-factor authentication is used by the staff (mandatory for the panel), and their
  // account is the same as in the app: the login here also has to ask for the code.
  plugins: [usernameClient(), anonymousClient(), twoFactorClient()],
});

/** The error texts of the account screens (`auth:errors.*`); the values are i18n keys. */
export type AuthErrorKey =
  | 'tooManyAttempts'
  | 'credentialsNotRecognized'
  | 'invalidCode'
  | 'invalidBackupCode'
  | 'twoFactorExpired'
  | 'logInFailed'
  | 'signUpFailed'
  | 'invalidLink'
  | 'usernameTaken'
  | 'emailTaken'
  | 'usernameTooShort'
  | 'usernameTooLong'
  | 'invalidUsername'
  | 'invalidEmail'
  | 'passwordTooShort'
  | 'passwordTooLong'
  | 'betaMissing'
  | 'betaInvalid';

/**
 * Better Auth's errors arrive in English with a `code` of their own: here, which of ours says
 * the same. The one that isn't here keeps the screen's general text.
 */
export const AUTH_ERRORS: Readonly<Partial<Record<string, AuthErrorKey>>> = {
  USERNAME_IS_ALREADY_TAKEN: 'usernameTaken',
  USER_ALREADY_EXISTS: 'emailTaken',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'emailTaken',
  USERNAME_TOO_SHORT: 'usernameTooShort',
  USERNAME_TOO_LONG: 'usernameTooLong',
  INVALID_USERNAME: 'invalidUsername',
  INVALID_EMAIL: 'invalidEmail',
  PASSWORD_TOO_SHORT: 'passwordTooShort',
  PASSWORD_TOO_LONG: 'passwordTooLong',
  INVALID_TOKEN: 'invalidLink',
  TOKEN_EXPIRED: 'invalidLink',
  INVALID_TWO_FACTOR_COOKIE: 'twoFactorExpired',
  TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: 'tooManyAttempts',
  ACCOUNT_TEMPORARILY_LOCKED: 'tooManyAttempts',
};

/**
 * The text, in the current language, for a Better Auth error. Too many requests in a row (429)
 * is always said the same; if not, the code's or `fallback`. The sign-in passes `codes` empty:
 * there it isn't said what fails, only that the details aren't recognized.
 */
export function authErrorMessage(
  error: { code?: string | undefined; status?: number | undefined } | null,
  fallback: AuthErrorKey,
  codes: Readonly<Partial<Record<string, AuthErrorKey>>> = AUTH_ERRORS,
): string {
  const key: AuthErrorKey =
    error?.status === 429
      ? 'tooManyAttempts'
      : ((error?.code === undefined ? undefined : codes[error.code]) ?? fallback);
  return translate(`errors.${key}`, { ns: 'auth' });
}

/**
 * If the sign-up was rejected because accounts can't be created from here right now (docs/09,
 * ban evasion), its text; if not, null. Neutral: it doesn't say why.
 */
export function signUpBlockedMessage(
  error: { code?: string | undefined; contact?: unknown } | null,
): string | null {
  if (error?.code !== SIGNUP_BLOCKED_ERROR) return null;
  // The refusal brings where to write (0.0.30): the instance's `CONTACT_EMAIL`, if it has one.
  return signUpBlockedText(typeof error.contact === 'string' ? error.contact : null);
}

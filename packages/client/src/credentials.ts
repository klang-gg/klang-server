/**
 * Changing your sign-in details (Settings › Account and Settings › Security on the web, You ›
 * Account on the phone; docs/19, M1-O): the username, the email and the password, each confirmed
 * with your password and, with two-step verification, your app's code. The API decides
 * (credentials.ts there); here are the same rules from `@klang/shared` to warn before sending, the
 * API's errors spread by the field they refer to, and the state each form shares. The forms and
 * their texts are each client's: the few sentences this module picks come from `text`.
 */
import {
  ErrorCode,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  normalizeUsername,
  passwordSchema,
  usernameSchema,
  type ChangeEmail,
  type ChangePassword,
  type ChangeUsername,
  type PublicUser,
} from '@klang/shared';
import { useState } from 'react';

import { ApiRequestError, api } from './api.js';

/** The sentences the errors need, in the reader's language (the web's `settings` keys). */
export type CredentialText =
  /** `change.errors.couldNotSave` */
  | 'couldNotSave'
  /** `common.tooManyAttempts` */
  | 'tooManyAttempts'
  /** `common.wrongPassword` */
  | 'wrongPassword'
  /** `change.errors.samePassword` */
  | 'samePassword'
  /** `change.errors.alreadyYourEmail` */
  | 'alreadyYourEmail';

/** The API's errors, spread by the field they refer to. */
export interface FieldErrors {
  readonly fields: Readonly<Record<string, string>>;
  readonly general: string | null;
}

export const NO_ERRORS: FieldErrors = { fields: {}, general: null };

/** When typing in a field, its error stops applying. */
export function withoutError(errors: FieldErrors, field: string): FieldErrors {
  const { [field]: _removed, ...rest } = errors.fields;
  return { ...errors, fields: rest };
}

/**
 * What the API says in `details` for a field (credentials.ts) arrives in English: here goes the
 * translated text for each of the ones it sends. If another one arrives, the code's.
 */
function detailText(field: string, fallback: string, text: (key: CredentialText) => string) {
  switch (field) {
    case 'newPassword':
      return text('samePassword');
    case 'email':
      return text('alreadyYourEmail');
    default:
      return fallback;
  }
}

/**
 * A failed change's errors. Called on failure (not on render), so `text` gives the sentences in
 * that moment's language.
 */
export function credentialErrors(
  error: unknown,
  text: (key: CredentialText) => string,
): FieldErrors {
  if (!(error instanceof ApiRequestError)) {
    return { fields: {}, general: text('couldNotSave') };
  }
  if (error.status === 429) {
    return { fields: {}, general: text('tooManyAttempts') };
  }
  switch (error.code) {
    case ErrorCode.INVALID_CREDENTIALS:
      return { fields: { password: text('wrongPassword') }, general: null };
    case ErrorCode.INVALID_TWO_FACTOR_CODE:
      return { fields: { code: error.message }, general: null };
    case ErrorCode.USERNAME_TAKEN:
      return { fields: { username: error.message }, general: null };
    case ErrorCode.INVALID_BODY: {
      // Ours arrives as `{ field: message }`; Zod's, as `[{ path, message }]`. Their messages
      // are in English: from Zod's only the field is used, with the (already translated) text
      // of the code, because the forms validate beforehand with the same rules.
      const details = error.details;
      const fields: Record<string, string> = {};
      if (Array.isArray(details)) {
        for (const { path } of details as { path: string; message: string }[]) {
          fields[path] ??= error.message;
        }
      } else if (details && typeof details === 'object') {
        for (const [key, value] of Object.entries(details)) {
          if (typeof value === 'string') fields[key] = detailText(key, error.message, text);
        }
      }
      return Object.keys(fields).length > 0
        ? { fields, general: null }
        : { fields: {}, general: error.message };
    }
    default:
      return { fields: {}, general: error.message };
  }
}

/** The authenticator app's code: six digits (spaces around it don't count). */
export function isTwoFactorCode(code: string): boolean {
  return /^\d{6}$/.test(code.trim());
}

/**
 * What the forms share: the password, the code and the errors. The code is asked for from the
 * start if the account has 2FA, and also if the API says it's needed (in case what was read about
 * the account was from before it was set up).
 */
export function useCredentialConfirmation(
  hasTwoFactor: boolean,
  text: (key: CredentialText) => string,
) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeRequested, setCodeRequested] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>(NO_ERRORS);
  const needsCode = hasTwoFactor || codeRequested;

  return {
    password,
    code,
    errors,
    needsCode,
    /** When typing in a field, its error stops applying. */
    onPassword: (value: string) => {
      setPassword(value);
      setErrors((previous) => withoutError(previous, 'password'));
    },
    onCode: (value: string) => {
      setCode(value);
      setErrors((previous) => withoutError(previous, 'code'));
    },
    clearError: (field: string) => {
      setErrors((previous) => ({ ...withoutError(previous, field), general: null }));
    },
    fail: (error: unknown) => {
      if (error instanceof ApiRequestError && error.code === ErrorCode.INVALID_TWO_FACTOR_CODE) {
        setCodeRequested(true);
      }
      setErrors(credentialErrors(error, text));
    },
    reset: () => {
      setPassword('');
      setCode('');
      setErrors(NO_ERRORS);
    },
    ready: password !== '' && (!needsCode || isTwoFactorCode(code)),
    credentials: () => ({
      password,
      ...(needsCode ? { code: code.trim() } : {}),
    }),
  };
}

export type CredentialConfirmation = ReturnType<typeof useCredentialConfirmation>;

/**
 * What's wrong with a username being typed, or null (also while it's empty). `usernameSchema`'s
 * messages are in English and its three rules are `refine`s (all `custom`): which one failed is
 * found by checking the value with the same constants, in the order the schema checks them.
 */
export function usernameProblem(username: string): 'tooShort' | 'tooLong' | 'characters' | null {
  if (username === '' || usernameSchema.safeParse(username).success) return null;
  const normalized = normalizeUsername(username);
  if (normalized.length < USERNAME_MIN_LENGTH) return 'tooShort';
  if (normalized.length > USERNAME_MAX_LENGTH) return 'tooLong';
  return 'characters';
}

/** What's wrong with a new password being typed, or null (also while it's empty). */
export function passwordProblem(password: string): 'short' | 'long' | null {
  if (password === '') return null;
  const validation = passwordSchema.safeParse(password);
  if (validation.success) return null;
  return validation.error.issues[0]?.code === 'too_big' ? 'long' : 'short';
}

/** Changes the username: your user comes back already changed. */
export function changeUsername(input: ChangeUsername): Promise<PublicUser> {
  return api.put<PublicUser>('/api/v1/users/@me/username', input);
}

/** Asks to change the email: it changes when the link sent to the new one is opened. */
export function requestEmailChange(input: ChangeEmail): Promise<null> {
  return api.post('/api/v1/users/@me/email', input);
}

/** Changes the password, and if asked, closes the other sessions (this one stays). */
export function changePassword(input: ChangePassword): Promise<null> {
  return api.post('/api/v1/users/@me/password', input);
}

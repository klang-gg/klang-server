/**
 * The API's errors in the panel's language. The API says them in English (`message`, kept for
 * the logs): here they're said by their `code` (`errors:code.<NAME>`), as the web does, but
 * with the panel's own texts (they're read by the staff, not by the person they're about).
 */
import { ErrorCode } from '@klang/shared';

import { i18next, translate } from '../i18n/index.js';

type CodeName = keyof typeof ErrorCode;

const CODE_NAMES = new Map<number, CodeName>(
  (Object.entries(ErrorCode) as [CodeName, number][]).map(([name, code]) => [code, name]),
);

/** The message of a code coming from the API; one we don't know, the generic one. */
export function errorMessage(code: number): string {
  const name = CODE_NAMES.get(code) ?? 'UNKNOWN_ERROR';
  return translate(`errors:code.${name}`);
}

/** When there's no answer at all: no network, or the browser cut the request. */
export function offlineMessage(): string {
  return translate('errors:offline');
}

/**
 * The text of a `details` field the API explains in the panel's routes (the keys are the
 * API's field names: wire). `provider` (the payment provider, Stripe) and `igdb` with a 502
 * mean that service didn't answer; `polar`, from an API before 0.0.29, the same. What has no
 * text of ours (what Stripe says when it rejects something, for example) is shown as it
 * arrives.
 */
export function detailText(field: string, value: string, status: number): string {
  if ((field === 'provider' || field === 'polar') && status === 502) {
    return translate('errors:providerDown');
  }
  if (field === 'igdb' && status === 502) return translate('errors:igdbDown');
  // The key comes from what arrives, so it can't be typed: the resource is read as is.
  const text: unknown = i18next.getResource(
    i18next.resolvedLanguage ?? i18next.language,
    'errors',
    `detail.${field}`,
  );
  return typeof text === 'string' ? text : value;
}

/** A failure that isn't the API's (it threw something that isn't an `Error`). */
export function genericFailure(): string {
  return translate('errors:failed');
}

/**
 * The closed beta on the web (phase 9): if it's closed, creating an account (registered or
 * entering without registering) asks for an invite code. Whoever already has an account
 * signs in without it.
 */
import {
  BETA_HEADER,
  BETA_ERRORS,
  formatBetaCode,
  normalizeBetaCode,
  looksLikeBetaCode,
  type BetaStatus,
} from '@klang/shared';
import { useQuery } from '@tanstack/react-query';

import { translate } from '../i18n/index.js';

import { api } from './api.js';
import { signUpBlockedMessage, authErrorMessage, type AuthErrorKey } from './auth-client.js';
import { BUILD_EDITION, onInstance, useInstance } from './instance.js';
import { readItem } from './stored-item.js';

/**
 * Asked once per visit: it doesn't change while the page is open. It also says which instance
 * this is (0.0.30, docs/14), for the screens before signing in, where there's no `READY` yet.
 */
export function useClosedBeta(): { closed: boolean; loading: boolean } {
  const status = useQuery(betaQuery(true));
  return { closed: status.data?.closed ?? false, loading: status.isPending };
}

function betaQuery(enabled: boolean) {
  return {
    queryKey: ['beta'],
    queryFn: async () => {
      const beta = await api.get<BetaStatus>('/api/v1/beta');
      onInstance(beta.instance);
      return beta;
    },
    staleTime: Infinity,
    retry: 1,
    enabled,
  };
}

/**
 * The sign-in screen of a self install (0.0.30): it needs to know whether the instance sends
 * email before offering to reset a password. The same request as sign-up's, shared by its key;
 * in Klang Cloud nothing is asked (it always sends email).
 */
export function useInstanceBeforeSignIn(): void {
  useQuery(betaQuery(BUILD_EDITION === 'self'));
}

const KEY = 'klang:beta-code';

/** As shown in the field: with its hyphen if it's already complete. */
function forDisplay(text: string): string {
  return looksLikeBetaCode(text) ? formatBetaCode(normalizeBetaCode(text)) : text;
}

/**
 * The code the link brings (`?code=…`) or the one already typed in this tab: if you go from
 * the sign-in to the registration, you don't have to type it again.
 *
 * `?codigo=` is the old name, from when URLs were in Spanish: it still works for links already
 * handed out. It can be removed with the old routes (lib/old-routes.ts).
 */
export function storedBetaCode(): string {
  const query = new URLSearchParams(window.location.search);
  const fromLink = query.get('code') ?? query.get('codigo'); // spanish-ok: the parameter of beta links already handed out
  if (fromLink) return forDisplay(fromLink);
  try {
    return forDisplay(readItem(sessionStorage, KEY) ?? '');
  } catch {
    return '';
  }
}

export function storeBetaCode(code: string): void {
  try {
    sessionStorage.setItem(KEY, normalizeBetaCode(code));
  } catch {
    // Without storage (strict private browsing): it's typed again and that's it.
  }
}

/** The headers with the code, for the Better Auth request that creates the account. */
export function betaHeaders(code: string): Record<string, string> {
  const clean = normalizeBetaCode(code);
  return clean === '' ? {} : { [BETA_HEADER]: clean };
}

/** If the Better Auth error is the beta's, the text to show it; if not, null. */
export function betaErrorMessage(error: { code?: string | undefined } | null): string | null {
  if (error?.code === BETA_ERRORS.missing) {
    // A self-hosted install's closed registration is by invite, not a beta (docs/14).
    const selfHosted = useInstance.getState().instance.edition === 'self';
    return translate(selfHosted ? 'errors.inviteOnlyMissing' : 'errors.betaMissing', {
      ns: 'auth',
    });
  }
  if (error?.code === BETA_ERRORS.invalid) {
    return translate('errors.betaInvalid', { ns: 'auth' });
  }
  return null;
}

/** The error when creating the account because of the code: it's shown under its field. */
export class BetaCodeError extends Error {}

/**
 * Throws the Better Auth error when creating the account: if accounts can't be created from
 * here right now, with its text; if it's the beta's, as the beta's. If not, with its code's
 * text (`authErrorMessage`) or, if there's none, `fallback`'s.
 */
export function throwSignUpError(
  error: { code?: string | undefined; status?: number | undefined } | null,
  fallback: AuthErrorKey,
): never {
  const blocked = signUpBlockedMessage(error);
  if (blocked !== null) throw new Error(blocked);
  const betaError = betaErrorMessage(error);
  throw betaError === null
    ? new Error(authErrorMessage(error, fallback))
    : new BetaCodeError(betaError);
}

/**
 * The account and GDPR on the client (phase 9; docs/02, GDPR): downloading your data, the
 * requested deletion and what happens when the gateway closes with 4011.
 */
import { exportFileName, type ApiErrorBody } from '@klang/shared';
import { create } from 'zustand';

import { formatter } from '../i18n/format.js';

import { ApiRequestError } from './api.js';
import { authClient } from './auth-client.js';
import { API_URL } from './env.js';

interface AccountState {
  /**
   * The account has its deletion requested (the API answered 3006): ISO of when it'll be
   * deleted. Meanwhile, the app only shows the screen to recover it.
   */
  readonly deletionScheduledFor: string | null;
}

export const useAccountDeletion = create<AccountState>(() => ({ deletionScheduledFor: null }));

/**
 * Settings › Security › "Active sessions" (`GET /users/@me/sessions`, @klang/client). Fetched
 * again when the gateway says the list changed (`SESSIONS_UPDATE`) or after a gap (a new `READY`).
 */
export { OPEN_SESSIONS_KEY } from '@klang/client/open-sessions';

export const markDeletionPending = (when: string | null): void => {
  if (useAccountDeletion.getState().deletionScheduledFor === null) {
    useAccountDeletion.setState({ deletionScheduledFor: when ?? new Date().toISOString() });
  }
};

/**
 * This tab has just requested the deletion: the gateway's 4011 close reaches it too, and it
 * doesn't have to send it to the sign-in before it sees the confirmation.
 */
let requestingDeletion = false;
export const startDeletion = (): void => {
  requestingDeletion = true;
};

/**
 * Goes out to the sign-in, first deleting the session cookie, which the server has already
 * closed. It isn't cosmetic: with that old cookie set, Better Auth answers fine when signing in
 * again but takes the new cookie down with it, and the person is left out without knowing why.
 */
export function exitToSignIn(): void {
  void authClient
    .signOut()
    .catch(() => undefined)
    .finally(() => {
      window.location.assign('/');
    });
}

/** The gateway has closed with 4011: the account no longer has a session here. To the sign-in. */
export function onAccountClosed(): void {
  if (requestingDeletion) return;
  exitToSignIn();
}

/**
 * Downloads the copy of your data. It requests it with the session (cookie) and saves it as a
 * file from the browser: a normal link wouldn't work on desktop, which opens outside the app
 * any address that isn't its own.
 */
export async function downloadMyData(username: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_URL}/api/v1/users/@me/export`, { credentials: 'include' });
  } catch {
    throw new ApiRequestError(
      {
        code: 0,
        message: 'Could not reach the server.',
      },
      0,
    );
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiRequestError(
      body ?? { code: 0, message: 'Could not prepare the download.' },
      response.status,
    );
  }

  const file = await response.blob();
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = exportFileName(username, new Date());
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has already started saving it; the URL is only needed for an instant.
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 10_000);
}

/** "November 8, 2026", in the active language. */
export function longDate(iso: string): string {
  return formatter().date(iso, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

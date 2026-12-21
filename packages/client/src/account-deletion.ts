/**
 * Asking to delete your account (GDPR, phase 9; docs/02, GDPR), shared by the web's Settings ›
 * Privacy and the phone's You › Account (docs/19, M1-O): what's sent, when it's ready to send and
 * what a refusal means. The form, its warnings and what happens after are each client's.
 *
 * A registered account confirms with its password (and the 2FA code if it has it: only asked for
 * if the API says it's needed); an anonymous one types its username. The API refuses while you
 * own servers with other people in them (`ACCOUNT_OWNS_SERVERS`, with the list).
 */
import {
  DELETION_GRACE_DAYS,
  ErrorCode,
  type DeletionBlockingServer,
  type DeletionRequested,
  type RequestDeletion,
} from '@klang/shared';

import { ApiRequestError, api } from './api.js';
import { isTwoFactorCode } from './credentials.js';

const DAY_MS = 86_400_000;

/** What the form has, as typed. */
export interface DeletionForm {
  readonly isAnonymous: boolean;
  /** Your username: an anonymous account types it to confirm. */
  readonly username: string;
  readonly typedUsername: string;
  readonly password: string;
  readonly code: string;
  readonly needsCode: boolean;
}

/** Whether the form can be sent. */
export function deletionReady(form: DeletionForm): boolean {
  return form.isAnonymous
    ? form.typedUsername.trim().toLowerCase() === form.username.toLowerCase()
    : form.password.length > 0 && (!form.needsCode || isTwoFactorCode(form.code));
}

/** What's sent to confirm it. */
export function deletionInput(form: DeletionForm): RequestDeletion {
  return form.isAnonymous
    ? { username: form.typedUsername.trim() }
    : { password: form.password, ...(form.needsCode ? { code: form.code.trim() } : {}) };
}

/** Asks for the deletion: a registered account's comes with its date; an anonymous one's, null. */
export function requestAccountDeletion(input: RequestDeletion): Promise<DeletionRequested> {
  return api.post<DeletionRequested>('/api/v1/users/@me/deletion', input);
}

/** When it would be deleted if asked now (the warning says the date). */
export function deletionDateFrom(now: number): Date {
  return new Date(now + DELETION_GRACE_DAYS * DAY_MS);
}

/** What a refusal means for the form. */
export interface DeletionFailure {
  /** The servers in the way (the ones already handed over are left out), or null. */
  readonly blockingServers: readonly DeletionBlockingServer[] | null;
  /** The password was wrong: the field says so. */
  readonly wrongPassword: boolean;
  /** The code's error (already in the reader's language), or null. */
  readonly codeError: string | null;
  /** From now on the code is needed (the API asked for it). */
  readonly needsCode: boolean;
  /**
   * What goes under the form: too many attempts, the API's text, or (without an API answer) the
   * client's "couldn't delete it"; null when a field or the servers already say it.
   */
  readonly general:
    | { readonly kind: 'tooManyAttempts' }
    | { readonly kind: 'message'; readonly message: string }
    | { readonly kind: 'failed' }
    | null;
}

export function deletionFailure(
  error: unknown,
  transferred: readonly string[] = [],
): DeletionFailure {
  const code = error instanceof ApiRequestError ? error.code : null;
  const blockingServers =
    error instanceof ApiRequestError && code === ErrorCode.ACCOUNT_OWNS_SERVERS
      ? ((error.details as { servers?: DeletionBlockingServer[] } | null)?.servers ?? []).filter(
          (server) => !transferred.includes(server.id),
        )
      : null;
  const wrongPassword = code === ErrorCode.INVALID_CREDENTIALS;
  const wrongCode = code === ErrorCode.INVALID_TWO_FACTOR_CODE;
  const general: DeletionFailure['general'] =
    blockingServers !== null || wrongPassword || wrongCode
      ? null
      : error instanceof ApiRequestError
        ? error.status === 429
          ? { kind: 'tooManyAttempts' }
          : { kind: 'message', message: error.message }
        : { kind: 'failed' };
  return {
    blockingServers,
    wrongPassword,
    codeError: wrongCode && error instanceof Error ? error.message : null,
    needsCode: wrongCode,
    general,
  };
}

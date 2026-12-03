/**
 * Client for our own API (`/api/v1`).
 *
 * The API always answers `{ code, message, details? }` when something goes wrong, so
 * here it's turned into an exception that already carries the message ready to
 * show: the screens don't have to make up error texts.
 *
 * The message is translated by the `code`, in the reader's language (i18n/errors.ts). The
 * server's `message`, in English, is kept separately for the logs.
 */
import { ErrorCode, type ApiErrorBody } from '@klang/shared';

import { errorMessage, offlineMessage } from '../i18n/errors.js';

import { markDeletionPending } from './account.js';
import { API_URL } from './env.js';
import { markSanctioned } from './platform-moderation.js';

export class ApiRequestError extends Error {
  readonly code: number;
  readonly status: number;
  readonly details: unknown;
  /** What the server said, in English: for the logs, not for the screen. */
  readonly serverMessage: string;

  constructor(body: ApiErrorBody, status: number) {
    super(status === 0 ? offlineMessage() : errorMessage(body.code, body.details));
    this.name = 'ApiRequestError';
    this.code = body.code;
    this.status = status;
    this.details = body.details;
    this.serverMessage = body.message;
  }
}

/** No response: it didn't even arrive. The text shown comes from `offlineMessage`. */
const OFFLINE: ApiErrorBody = {
  code: 0,
  message: 'No connection to the server.',
};

async function request<T = null>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;

  try {
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json');

    response = await fetch(`${API_URL}${path}`, { ...init, credentials: 'include', headers });
  } catch {
    // `fetch` throws "Failed to fetch" when there's no network or the browser cuts the
    // request. That isn't shown to anyone: it doesn't say what happened nor what to do.
    throw new ApiRequestError(OFFLINE, 0);
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
    // With a sanction in force the API says no to everything: what's due is its screen.
    if (body?.code === ErrorCode.ACCOUNT_SANCTIONED) markSanctioned();
    // With the deletion requested, the same: its screen, to recover it (phase 9).
    if (body?.code === ErrorCode.ACCOUNT_PENDING_DELETION) {
      const { scheduledFor } = (body.details ?? {}) as { scheduledFor?: string };
      markDeletionPending(scheduledFor ?? null);
    }
    throw new ApiRequestError(body ?? OFFLINE, response.status);
  }

  // A 204 brings no body, and `response.json()` on an empty body throws. The routes that
  // confirm without returning anything (mark read, typing, delete) are 204.
  if (response.status === 204) return null as T;

  return (await response.json()) as T;
}

export const api = {
  get: <T = null>(path: string) => request<T>(path),
  post: <T = null>(path: string, body?: unknown, headers?: Record<string, string>) =>
    request<T>(path, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
      ...(headers === undefined ? {} : { headers }),
    }),
  patch: <T = null>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  put: <T = null>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body ?? {}) }),
  /** With a body only where the route asks for one (deleting an application, typing its name). */
  delete: <T = null>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'DELETE',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
};

/**
 * Client for our own API (`/api/v1`).
 *
 * The API always answers `{ code, message, details? }` when something goes wrong, so
 * here it's turned into an exception that already carries the message ready to
 * show: the screens don't have to make up error texts.
 *
 * The message is translated by the `code`, in the reader's language (the app's `errorText`,
 * platform.ts). The server's `message`, in English, is kept separately for the logs.
 */
import { ErrorCode, type ApiErrorBody } from '@klang/shared';

import { clientConfig, requireClientConfig, type PlatformRequest } from './platform.js';

export class ApiRequestError extends Error {
  readonly code: number;
  readonly status: number;
  readonly details: unknown;
  /** What the server said, in English: for the logs, not for the screen. */
  readonly serverMessage: string;

  constructor(body: ApiErrorBody, status: number) {
    super(textOf(body, status));
    this.name = 'ApiRequestError';
    this.code = body.code;
    this.status = status;
    this.details = body.details;
    this.serverMessage = body.message;
  }
}

/** The text to show; without the app's texts (a unit test), the server's, in English. */
function textOf(body: ApiErrorBody, status: number): string {
  const config = clientConfig();
  if (config === null) return body.message;
  return status === 0 ? config.offlineText() : config.errorText(body.code, body.details);
}

/** No response: it didn't even arrive. The text shown comes from `offlineText`. */
const OFFLINE: ApiErrorBody = {
  code: 0,
  message: 'No connection to the server.',
};

async function request<T = null>(
  path: string,
  init: {
    readonly method: PlatformRequest['method'];
    readonly body?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
): Promise<T> {
  const config = requireClientConfig();
  let response;

  try {
    response = await config.platform.request(`${config.platform.apiUrl}${path}`, {
      method: init.method,
      headers: { ...init.headers, 'content-type': 'application/json' },
      ...(init.body === undefined ? {} : { body: init.body }),
    });
  } catch {
    // `fetch` throws "Failed to fetch" when there's no network or the browser cuts the
    // request. That isn't shown to anyone: it doesn't say what happened nor what to do.
    throw new ApiRequestError(OFFLINE, 0);
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
    // With a sanction in force the API says no to everything: what's due is its screen.
    if (body?.code === ErrorCode.ACCOUNT_SANCTIONED) config.onAccountSanctioned();
    // With the deletion requested, the same: its screen, to recover it (phase 9).
    if (body?.code === ErrorCode.ACCOUNT_PENDING_DELETION) {
      const { scheduledFor } = (body.details ?? {}) as { scheduledFor?: string };
      config.onDeletionPending(scheduledFor ?? null);
    }
    throw new ApiRequestError(body ?? OFFLINE, response.status);
  }

  // A 204 brings no body, and `response.json()` on an empty body throws. The routes that
  // confirm without returning anything (mark read, typing, delete) are 204.
  if (response.status === 204) return null as T;

  return (await response.json()) as T;
}

export const api = {
  get: <T = null>(path: string) => request<T>(path, { method: 'GET' }),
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

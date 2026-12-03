/**
 * Client for the panel's API (`/api/admin/v1`) and the regular one (`/api/v1`).
 *
 * The API always answers `{ code, message, details? }` when something goes wrong, so here it's turned into an exception that already carries the message
 * ready to show: screens don't have to make up error texts. The API's `message` is in
 * English; the panel says it by its `code`, in its own language (errors.ts).
 */
import type { ApiErrorBody } from '@klang/shared';

import { API_URL } from './env.js';
import { errorMessage, offlineMessage } from './errors.js';

export class ApiRequestError extends Error {
  readonly code: number;
  readonly status: number;
  readonly details: unknown;

  constructor(body: ApiErrorBody, status: number) {
    // Without a response (`status` 0), the text is ours.
    super(status === 0 ? offlineMessage() : errorMessage(body.code));
    this.name = 'ApiRequestError';
    this.code = body.code;
    this.status = status;
    this.details = body.details;
  }
}

const OFFLINE: ApiErrorBody = {
  code: 0,
  message: 'Could not reach the server.',
};

async function request<T = null>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;

  try {
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json');

    response = await fetch(`${API_URL}${path}`, { ...init, credentials: 'include', headers });
  } catch {
    // `fetch` throws "Failed to fetch" when there's no network or the browser cuts the
    // request. That isn't shown to anyone: it says neither what happened nor what to do.
    throw new ApiRequestError(OFFLINE, 0);
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiRequestError(body ?? OFFLINE, response.status);
  }

  // A 204 has no body, and `response.json()` on an empty body throws. The routes that
  // confirm without returning anything (mark read, typing, delete) are 204.
  if (response.status === 204) return null as T;

  return (await response.json()) as T;
}

export const api = {
  get: <T = null>(path: string) => request<T>(path),
  post: <T = null>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  patch: <T = null>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  put: <T = null>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body ?? {}) }),
  delete: <T = null>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'DELETE',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
};

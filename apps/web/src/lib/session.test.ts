import { ErrorCode } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import {
  STARTUP_RETRIES,
  UnexpectedResponse,
  startupRetryDelay,
  looksLikeUser,
  retryStartup,
} from './session.js';

const failure = (status: number, code: ErrorCode = ErrorCode.UNKNOWN_ERROR) =>
  new ApiRequestError({ code, message: '' }, status);

describe('retryStartup', () => {
  it('repeats a few times a network failure, a 5xx, a 429 or a 403 from in front', () => {
    for (const error of [failure(0), failure(500), failure(429), failure(403)]) {
      expect(retryStartup(0, error)).toBe(true);
      expect(retryStartup(STARTUP_RETRIES - 1, error)).toBe(true);
      expect(retryStartup(STARTUP_RETRIES, error)).toBe(false);
    }
  });

  it('does not repeat what is an answer: a sanction, a requested deletion, something that is not a user', () => {
    expect(retryStartup(0, failure(403, ErrorCode.ACCOUNT_SANCTIONED))).toBe(false);
    expect(retryStartup(0, failure(403, ErrorCode.ACCOUNT_PENDING_DELETION))).toBe(false);
    expect(retryStartup(0, new UnexpectedResponse())).toBe(false);
  });
});

describe('startupRetryDelay', () => {
  it('grows: 1 s and 2 s', () => {
    expect(startupRetryDelay(0)).toBe(1_000);
    expect(startupRetryDelay(1)).toBe(2_000);
  });
});

describe('looksLikeUser', () => {
  it('accepts a user even if it brings fields the web does not know yet', () => {
    expect(looksLikeUser({ id: '1', username: 'ana', somethingNew: true })).toBe(true);
  });

  it('does not take any JSON as a user', () => {
    expect(looksLikeUser(null)).toBe(false);
    expect(looksLikeUser('<html>')).toBe(false);
    expect(looksLikeUser({ hello: 1 })).toBe(false);
    expect(looksLikeUser({ id: 1, username: 'ana' })).toBe(false);
  });
});

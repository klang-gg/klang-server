import type { BotBetaRequest } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { betaRequestState } from './applications.js';

/** What the closed beta's screen offers (U15), from who you are and your latest request. */
describe('the closed beta’s screen', () => {
  const now = Date.parse('2026-11-15T12:00:00.000Z');
  const verified = { isAnonymous: false, emailVerified: true };
  const request = (changes: Partial<BotBetaRequest>): BotBetaRequest => ({
    id: '1',
    status: 'pending',
    text: 'A bot that posts our patch notes.',
    link: null,
    createdAt: '2026-11-10T12:00:00.000Z',
    decidedAt: null,
    reason: null,
    retryAt: null,
    ...changes,
  });

  it('a guest can’t ask, nor can an account without a confirmed email', () => {
    expect(betaRequestState(undefined, null, now).kind).toBe('guest');
    expect(betaRequestState({ isAnonymous: true }, null, now).kind).toBe('guest');
    expect(betaRequestState({ isAnonymous: false, emailVerified: false }, null, now).kind).toBe(
      'unverified',
    );
  });

  it('never asked: can ask', () => {
    expect(betaRequestState(verified, null, now).kind).toBe('canAsk');
  });

  it('a pending request shows as sent, also before confirming the email', () => {
    const pending = request({});
    expect(betaRequestState(verified, pending, now)).toEqual({ kind: 'pending', request: pending });
    expect(betaRequestState({ isAnonymous: false, emailVerified: false }, pending, now).kind).toBe(
      'pending',
    );
  });

  it('a rejection waits until its retryAt, then it can ask again', () => {
    const rejected = request({
      status: 'rejected',
      decidedAt: '2026-11-14T12:00:00.000Z',
      retryAt: '2026-12-14T12:00:00.000Z',
      reason: 'More detail, please.',
    });
    expect(betaRequestState(verified, rejected, now)).toEqual({
      kind: 'rejected',
      request: rejected,
      retryAt: '2026-12-14T12:00:00.000Z',
    });
    expect(betaRequestState(verified, rejected, Date.parse('2026-12-14T12:00:01.000Z')).kind).toBe(
      'canAsk',
    );
  });

  it('approved and later taken off the list: can ask again', () => {
    const approved = request({ status: 'approved', decidedAt: '2026-11-11T12:00:00.000Z' });
    expect(betaRequestState(verified, approved, now).kind).toBe('canAsk');
  });
});

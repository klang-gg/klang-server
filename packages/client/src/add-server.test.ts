import { ErrorCode, MAX_SERVERS_PER_USER, type Server } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  addServerIfMissing,
  createServerFailure,
  inviteCodeOf,
  joinServerFailure,
} from './add-server.js';
import { ApiRequestError } from './api.js';
import { useGatewayStore } from './gateway-store.js';

const refused = (code: ErrorCode, status: number, message = 'said', details?: unknown) =>
  new ApiRequestError({ code, message, details }, status);

describe('an invite pasted to join', () => {
  it('is its code, whether it is the code or the whole link', () => {
    expect(inviteCodeOf('ab3k9xyz')).toBe('ab3k9xyz');
    expect(inviteCodeOf('https://app.klang.gg/invite/ab3k9xyz')).toBe('ab3k9xyz');
    expect(inviteCodeOf('  app.klang.gg/invite/ab3k9xyz/  ')).toBe('ab3k9xyz');
    expect(inviteCodeOf('klang://invite/ab3k9xyz//')).toBe('ab3k9xyz');
  });

  it('is whatever is left when there is nothing else', () => {
    expect(inviteCodeOf('   ')).toBe('');
  });
});

describe('why a server could not be created', () => {
  it('is the daily limit, said in hours or in minutes', () => {
    expect(
      createServerFailure(refused(ErrorCode.RATE_LIMITED, 429, '', { retryAfterSeconds: 7200 })),
    ).toEqual({ kind: 'dailyLimitHours', count: 2 });
    expect(
      createServerFailure(refused(ErrorCode.RATE_LIMITED, 429, '', { retryAfterSeconds: 61 })),
    ).toEqual({ kind: 'dailyLimitMinutes', count: 2 });
    expect(
      createServerFailure(refused(ErrorCode.RATE_LIMITED, 429, '', { retryAfterSeconds: 5 })),
    ).toEqual({ kind: 'dailyLimitMinutes', count: 1 });
    // Without saying how long: a day.
    expect(createServerFailure(refused(ErrorCode.RATE_LIMITED, 429))).toEqual({
      kind: 'dailyLimitHours',
      count: 24,
    });
  });

  it('is the cap of servers, being offline, or something else', () => {
    expect(createServerFailure(refused(ErrorCode.PLAN_LIMIT_REACHED, 403))).toEqual({
      kind: 'tooManyServers',
      max: MAX_SERVERS_PER_USER,
    });
    expect(createServerFailure(refused(ErrorCode.UNKNOWN_ERROR, 0, 'No connection'))).toEqual({
      kind: 'asSaid',
      message: 'No connection',
    });
    expect(createServerFailure(refused(ErrorCode.MISSING_ACCESS, 403))).toEqual({
      kind: 'other',
    });
    expect(createServerFailure(new Error('boom'))).toEqual({ kind: 'other' });
  });
});

describe('why an invite could not be used', () => {
  it('names the cap, the ban and the rate limit', () => {
    expect(joinServerFailure(refused(ErrorCode.PLAN_LIMIT_REACHED, 403))).toEqual({
      kind: 'tooManyServers',
      max: MAX_SERVERS_PER_USER,
    });
    expect(joinServerFailure(refused(ErrorCode.MISSING_ACCESS, 403))).toEqual({ kind: 'banned' });
    expect(joinServerFailure(refused(ErrorCode.RATE_LIMITED, 429))).toEqual({
      kind: 'tooManyAttempts',
    });
  });

  it("lets the pause and the account's age say it in their own words", () => {
    expect(joinServerFailure(refused(ErrorCode.JOINS_PAUSED, 403, 'Paused until 5'))).toEqual({
      kind: 'asSaid',
      message: 'Paused until 5',
    });
    expect(joinServerFailure(refused(ErrorCode.ACCOUNT_TOO_NEW, 403, 'Too new'))).toEqual({
      kind: 'asSaid',
      message: 'Too new',
    });
  });

  it('is an invalid invite otherwise', () => {
    expect(joinServerFailure(refused(ErrorCode.UNKNOWN_INVITE, 404))).toEqual({ kind: 'invalid' });
    expect(joinServerFailure(new Error('boom'))).toEqual({ kind: 'invalid' });
  });
});

describe('the server just created or joined', () => {
  const server = (id: string, name: string) => ({ id, name, channels: [] }) as unknown as Server;

  beforeEach(() => {
    useGatewayStore.setState({ servers: [server('1', 'Old')] });
  });

  it('goes to the top of the rail when its GUILD_CREATE has not arrived', () => {
    addServerIfMissing(server('2', 'New'));
    expect(useGatewayStore.getState().servers.map((s) => s.id)).toEqual(['2', '1']);
  });

  it('is left alone when the gateway already brought it', () => {
    const before = useGatewayStore.getState().servers;
    addServerIfMissing(server('1', 'Answer'));
    expect(useGatewayStore.getState().servers).toBe(before);
  });
});

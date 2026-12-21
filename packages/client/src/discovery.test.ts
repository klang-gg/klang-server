import { ErrorCode, MAX_SERVERS_PER_USER } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import { discoveryJoinFailure, discoveryPath, discoveryQueryKey } from './discovery.js';

const refused = (code: ErrorCode, status: number, message = 'said') =>
  new ApiRequestError({ code, message }, status);

describe("Discovery's page", () => {
  it('asks only for what differs from the default', () => {
    expect(discoveryPath({}, null)).toBe('/api/v1/discovery/guilds');
    expect(discoveryPath({ sort: 'members' }, null)).toBe('/api/v1/discovery/guilds');
    expect(discoveryPath({ q: 'lo-fi beats', category: 'music', sort: 'activity' }, '9.12')).toBe(
      '/api/v1/discovery/guilds?q=lo-fi+beats&category=music&sort=activity&cursor=9.12',
    );
  });

  it('is cached under the same key for the same search, whatever is left out', () => {
    expect(discoveryQueryKey({})).toEqual(discoveryQueryKey({ q: undefined, sort: 'members' }));
    expect(discoveryQueryKey({ q: 'a' })).not.toEqual(discoveryQueryKey({ q: 'b' }));
  });
});

describe('why it could not join from Discovery', () => {
  it('names what the person can do something about', () => {
    expect(discoveryJoinFailure(refused(ErrorCode.UNKNOWN_GUILD, 404))).toEqual({
      kind: 'noLongerListed',
    });
    expect(discoveryJoinFailure(refused(ErrorCode.MISSING_ACCESS, 403))).toEqual({
      kind: 'banned',
    });
    expect(discoveryJoinFailure(refused(ErrorCode.PLAN_LIMIT_REACHED, 403))).toEqual({
      kind: 'tooManyServers',
      max: MAX_SERVERS_PER_USER,
    });
    expect(discoveryJoinFailure(refused(ErrorCode.RATE_LIMITED, 429))).toEqual({
      kind: 'tooManyAttempts',
    });
  });

  it("lets the pause, the account's age and being offline say it themselves", () => {
    expect(discoveryJoinFailure(refused(ErrorCode.JOINS_PAUSED, 403, 'Paused'))).toEqual({
      kind: 'asSaid',
      message: 'Paused',
    });
    expect(discoveryJoinFailure(refused(ErrorCode.UNKNOWN_ERROR, 0, 'Offline'))).toEqual({
      kind: 'asSaid',
      message: 'Offline',
    });
    expect(discoveryJoinFailure(new Error('boom'))).toEqual({ kind: 'other' });
  });
});

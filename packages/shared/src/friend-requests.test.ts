import { describe, expect, it } from 'vitest';

import { ErrorCode } from './error-codes.js';
import {
  DEFAULT_FRIEND_REQUESTS_FROM,
  FRIEND_REQUESTS_FROM,
  FRIEND_REQUEST_ERROR_CODES,
  friendRequestRefusal,
  friendRequestsFromSchema,
  type FriendRequestContext,
} from './friend-requests.js';

const stranger: FriendRequestContext = {
  setting: 'everyone',
  answersTheirRequest: false,
  mutualFriend: false,
  sharesServer: false,
};

describe('friendRequestRefusal (R1)', () => {
  it('by default, anyone can send one, as before 0.0.28', () => {
    expect(DEFAULT_FRIEND_REQUESTS_FROM).toBe('everyone');
    expect(friendRequestRefusal(stranger)).toBeNull();
  });

  it('"nobody" refuses everyone, even a friend of a friend who shares a server', () => {
    expect(
      friendRequestRefusal({
        ...stranger,
        setting: 'nobody',
        mutualFriend: true,
        sharesServer: true,
      }),
    ).toBe('nobody');
  });

  it('"friends of friends" lets only them through', () => {
    const setting = 'friends_of_friends';
    expect(friendRequestRefusal({ ...stranger, setting, mutualFriend: true })).toBeNull();
    expect(friendRequestRefusal({ ...stranger, setting })).toBe('friends_of_friends');
    // Sharing a server isn't enough with this one.
    expect(friendRequestRefusal({ ...stranger, setting, sharesServer: true })).toBe(
      'friends_of_friends',
    );
  });

  it('"mutual servers" lets only them through (a server with DMs off does not count: R3)', () => {
    const setting = 'mutual_servers';
    expect(friendRequestRefusal({ ...stranger, setting, sharesServer: true })).toBeNull();
    expect(friendRequestRefusal({ ...stranger, setting })).toBe('mutual_servers');
    expect(friendRequestRefusal({ ...stranger, setting, mutualFriend: true })).toBe(
      'mutual_servers',
    );
  });

  it('answering their own pending request is always allowed', () => {
    for (const setting of FRIEND_REQUESTS_FROM) {
      expect(friendRequestRefusal({ ...stranger, setting, answersTheirRequest: true })).toBeNull();
    }
  });

  it('each refusal has its own error code', () => {
    expect(FRIEND_REQUEST_ERROR_CODES).toEqual({
      nobody: ErrorCode.FRIEND_REQUESTS_CLOSED,
      friends_of_friends: ErrorCode.FRIEND_REQUESTS_FRIENDS_OF_FRIENDS,
      mutual_servers: ErrorCode.FRIEND_REQUESTS_MUTUAL_SERVERS,
    });
    expect(new Set(Object.values(FRIEND_REQUEST_ERROR_CODES)).size).toBe(3);
  });

  it('the setting only takes the four values', () => {
    expect(friendRequestsFromSchema.safeParse('friends').success).toBe(false);
    for (const value of FRIEND_REQUESTS_FROM) {
      expect(friendRequestsFromSchema.parse(value)).toBe(value);
    }
  });
});

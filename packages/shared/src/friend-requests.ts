/**
 * Who can send you a friend request (Klang 0.0.28, R1; docs/02, "Perfil y privacidad",
 * `user_settings.friend_requests_from`).
 *
 * The decision is pure and lives here so it can be tested without a database, like the DM one
 * (direct-messages.ts). The API gathers the data when someone asks for a friendship and asks.
 */
import { z } from 'zod';

import { ErrorCode } from './error-codes.js';

/** Settings › Privacy › "Who can send you friend requests". The order is the settings screen's. */
export const FRIEND_REQUESTS_FROM = [
  'everyone',
  'friends_of_friends',
  'mutual_servers',
  'nobody',
] as const;
export const friendRequestsFromSchema = z.enum(FRIEND_REQUESTS_FROM);
export type FriendRequestsFrom = z.infer<typeof friendRequestsFromSchema>;

/** What someone who hasn't touched the setting has: anyone, as before 0.0.28. */
export const DEFAULT_FRIEND_REQUESTS_FROM: FriendRequestsFrom = 'everyone';

/** Why a friend request is refused: the receiver's setting that doesn't let it through. */
export type FriendRequestRefusal = Exclude<FriendRequestsFrom, 'everyone'>;

export interface FriendRequestContext {
  /** The setting of whoever **receives** the request. */
  readonly setting: FriendRequestsFrom;
  /**
   * The receiver already asked the sender (a pending incoming request): "sending" one back is
   * accepting it, which is always allowed. Whoever asked can't be refused their own answer.
   */
  readonly answersTheirRequest: boolean;
  /** They have at least one friend in common. Only matters with `friends_of_friends`. */
  readonly mutualFriend: boolean;
  /**
   * They share a server **where the receiver allows DMs** (`guild_members.allow_dms`, R3): a
   * server where it's off doesn't count, the same rule as the DMs. Not DMs or groups. Only
   * matters with `mutual_servers`.
   */
  readonly sharesServer: boolean;
}

/**
 * `null` if the request can be sent; otherwise, the setting that refuses it. A block between
 * the two is checked before, as today (`BLOCKED_BY_USER`), and so are the requests that were
 * already pending when the setting changed: they stay (docs/07, R1).
 */
export function friendRequestRefusal(ctx: FriendRequestContext): FriendRequestRefusal | null {
  if (ctx.answersTheirRequest) return null;
  switch (ctx.setting) {
    case 'everyone':
      return null;
    case 'friends_of_friends':
      return ctx.mutualFriend ? null : 'friends_of_friends';
    case 'mutual_servers':
      return ctx.sharesServer ? null : 'mutual_servers';
    case 'nobody':
      return 'nobody';
  }
}

/** The API's error code for each reason (403). */
export const FRIEND_REQUEST_ERROR_CODES = {
  nobody: ErrorCode.FRIEND_REQUESTS_CLOSED,
  friends_of_friends: ErrorCode.FRIEND_REQUESTS_FRIENDS_OF_FRIENDS,
  mutual_servers: ErrorCode.FRIEND_REQUESTS_MUTUAL_SERVERS,
} as const satisfies Record<FriendRequestRefusal, ErrorCode>;

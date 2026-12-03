/**
 * Friendships and blocks.
 *
 * **Both directions** are stored, one row per direction (docs/02): that way reading "my
 * friends" is a single index scan, without OR or UNION. The price is that each change
 * touches two rows, which is why they all go in a transaction.
 */
import { and, eq, haveMutualFriend, inArray, ne, or, schema } from '@klang/db';
import {
  DEFAULT_FRIEND_REQUESTS_FROM,
  ErrorCode,
  FRIEND_REQUEST_ERROR_CODES,
  friendRequestRefusal,
  normalizeUsername,
  type FriendRequestsFrom,
  type Relationship,
  type RelationshipType,
} from '@klang/shared';

import { db } from './db.js';
import { sharesServerAllowingDms } from './dm-privacy.js';
import { ApiError } from './errors.js';
import { toPublicUser } from './serializers.js';

type Row = typeof schema.relationships.$inferSelect;

/**
 * The user with that name and, in the same query, who they accept friend requests from (Klang
 * 0.0.28, R1): `user_settings` by its key, as a left join (without a row, the default).
 */
async function findUserByUsername(username: string) {
  const [row] = await db
    .select({ user: schema.users, friendRequestsFrom: schema.userSettings.friendRequestsFrom })
    .from(schema.users)
    .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
    .where(eq(schema.users.username, normalizeUsername(username)))
    .limit(1);

  if (!row) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  // A soft-deleted user doesn't exist for anyone else.
  if (row.user.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return {
    ...row.user,
    friendRequestsFrom: row.friendRequestsFrom ?? DEFAULT_FRIEND_REQUESTS_FROM,
  };
}

/**
 * Whether `target`'s "Who can send you friend requests" lets `userId` ask (R1; docs/02,
 * "Perfil y privacidad"), or the error with its reason (`4100`-`4102`, 403). Only what the
 * setting needs is asked: nothing with "everyone" or "nobody", one query otherwise. A pending
 * request that existed before changing the setting stays (it isn't checked again).
 */
async function assertCanRequest(
  userId: bigint,
  target: { readonly id: bigint; readonly friendRequestsFrom: FriendRequestsFrom },
): Promise<void> {
  const setting = target.friendRequestsFrom;
  const refusal = friendRequestRefusal({
    setting,
    // Answering a request of theirs is accepted before getting here (`requestFriendship`).
    answersTheirRequest: false,
    mutualFriend:
      setting === 'friends_of_friends' && (await haveMutualFriend(db, userId, target.id)),
    // A server where the target turned DMs off doesn't count (R3), the same rule as the DMs.
    sharesServer:
      setting === 'mutual_servers' && (await sharesServerAllowingDms(userId, target.id)),
  });
  if (refusal !== null) throw new ApiError(FRIEND_REQUEST_ERROR_CODES[refusal], 403);
}

export async function listRelationships(userId: bigint): Promise<Relationship[]> {
  const rows = await db
    .select({ relationship: schema.relationships, user: schema.users })
    .from(schema.relationships)
    .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
    .where(eq(schema.relationships.userId, userId))
    .limit(1000);

  return rows.map(({ relationship, user }) => ({
    user: toPublicUser(user),
    type: relationship.type,
    createdAt: relationship.createdAt.toISOString(),
  }));
}

/** Is there a row of this type in this direction? */
async function relationBetween(userId: bigint, targetId: bigint): Promise<Row | null> {
  const [row] = await db
    .select()
    .from(schema.relationships)
    .where(
      and(eq(schema.relationships.userId, userId), eq(schema.relationships.targetId, targetId)),
    )
    .limit(1);

  return row ?? null;
}

export async function areFriends(a: bigint, b: bigint): Promise<boolean> {
  const row = await relationBetween(a, b);
  return row?.type === 'friend';
}

export async function isBlocked(a: bigint, b: bigint): Promise<boolean> {
  const [blocked] = await db
    .select()
    .from(schema.relationships)
    .where(
      and(
        eq(schema.relationships.type, 'blocked'),
        or(
          and(eq(schema.relationships.userId, a), eq(schema.relationships.targetId, b)),
          and(eq(schema.relationships.userId, b), eq(schema.relationships.targetId, a)),
        ),
      ),
    )
    .limit(1);

  return blocked !== undefined;
}

export interface RelationshipChange {
  readonly forUser: bigint;
  readonly withUser: bigint;
  readonly type: RelationshipType;
}

/**
 * Sends a request by username.
 *
 * If the other user had already sent you one, this accepts it instead of creating a second
 * one: it's what anyone crossing paths with the other at the same time expects.
 */
export async function requestFriendship(
  userId: bigint,
  username: string,
): Promise<RelationshipChange[]> {
  const target = await findUserByUsername(username);
  if (target.id === userId) throw new ApiError(ErrorCode.CANNOT_ADD_SELF, 400);
  // A bot has no friends nor requests (0.0.25, docs/02 "DMs de bots").
  if (target.bot) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { username: 'A bot can’t be a friend.' });
  }
  // With a block in either direction, the same answer as a username that doesn't exist:
  // `BLOCKED_BY_USER` told the blocked user they were (docs/09, the 0.0.22 review).
  if (await isBlocked(userId, target.id)) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);

  const existing = await relationBetween(userId, target.id);
  if (existing?.type === 'friend') return [];
  // Answering their request is always allowed, whatever their setting says (R1).
  if (existing?.type === 'pending_incoming') return acceptFriendship(userId, target.id);
  if (existing?.type === 'pending_outgoing') return [];
  await assertCanRequest(userId, target);

  await db.transaction(async (tx) => {
    await tx
      .insert(schema.relationships)
      .values([
        { userId, targetId: target.id, type: 'pending_outgoing' },
        { userId: target.id, targetId: userId, type: 'pending_incoming' },
      ])
      .onConflictDoNothing();
  });

  return [
    { forUser: userId, withUser: target.id, type: 'pending_outgoing' },
    { forUser: target.id, withUser: userId, type: 'pending_incoming' },
  ];
}

/**
 * On accepting, both rows become `friend`, and their `created_at` becomes now: from
 * that moment you're friends, and it's what "Friends since" says on the profile (docs/02).
 * The request's date is of no use to anyone anymore.
 */
export async function acceptFriendship(
  userId: bigint,
  targetId: bigint,
): Promise<RelationshipChange[]> {
  const incoming = await relationBetween(userId, targetId);
  if (incoming?.type !== 'pending_incoming') {
    throw new ApiError(ErrorCode.UNKNOWN_RELATIONSHIP, 404);
  }

  await db.transaction(async (tx) => {
    await tx
      .update(schema.relationships)
      .set({ type: 'friend', createdAt: new Date() })
      .where(
        or(
          and(eq(schema.relationships.userId, userId), eq(schema.relationships.targetId, targetId)),
          and(eq(schema.relationships.userId, targetId), eq(schema.relationships.targetId, userId)),
        ),
      );
  });

  return [
    { forUser: userId, withUser: targetId, type: 'friend' },
    { forUser: targetId, withUser: userId, type: 'friend' },
  ];
}

/** Your row towards someone, and theirs towards you **unless it's a block**. */
function ownRowAndTheirsUnlessBlocked(userId: bigint, targetId: bigint) {
  return or(
    and(eq(schema.relationships.userId, userId), eq(schema.relationships.targetId, targetId)),
    and(
      eq(schema.relationships.userId, targetId),
      eq(schema.relationships.targetId, userId),
      ne(schema.relationships.type, 'blocked'),
    ),
  );
}

/**
 * Declining, unfriending or unblocking: all three delete the rows. Never the other's block:
 * each block is its own row, and only whoever set it removes it. Before, the blocked user
 * blocked back and unblocked, and that deleted both (docs/09, the 0.0.22 review).
 */
export async function removeRelationship(userId: bigint, targetId: bigint): Promise<bigint[]> {
  const existing = await relationBetween(userId, targetId);
  if (!existing) throw new ApiError(ErrorCode.UNKNOWN_RELATIONSHIP, 404);

  await db.delete(schema.relationships).where(ownRowAndTheirsUnlessBlocked(userId, targetId));

  // If it was a block, the other user never found out and there's nothing to tell them.
  return existing.type === 'blocked' ? [userId] : [userId, targetId];
}

/**
 * Blocking deletes the friendship in both directions and leaves a **one-way** row: the
 * blocked user has no reason to know they are. If the other had blocked you first, their
 * block stays: two blocks, one per direction, and each one only lifts its own.
 */
export async function blockUser(userId: bigint, targetId: bigint): Promise<RelationshipChange[]> {
  if (userId === targetId) throw new ApiError(ErrorCode.CANNOT_ADD_SELF, 400);

  await db.transaction(async (tx) => {
    await tx.delete(schema.relationships).where(ownRowAndTheirsUnlessBlocked(userId, targetId));
    await tx.insert(schema.relationships).values({ userId, targetId, type: 'blocked' });
  });

  return [{ forUser: userId, withUser: targetId, type: 'blocked' }];
}

export async function usersById(ids: readonly bigint[]) {
  if (ids.length === 0) return [];
  return db
    .select()
    .from(schema.users)
    .where(inArray(schema.users.id, [...ids]))
    .limit(100);
}

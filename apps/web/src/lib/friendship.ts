/**
 * Friendship with someone, seen from their profile (October 2026):
 * adding them without copying their username, cancelling the request, accepting theirs.
 *
 * The state comes from the gateway's relationships (they arrive in the READY and with
 * `RELATIONSHIP_ADD`/`_REMOVE`), so the button changes by itself when the other person
 * accepts, and nothing needs to be requested. The calls are those of the friends page.
 */
import { ErrorCode } from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { ApiRequestError, api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

export type FriendshipState = 'none' | 'sent' | 'received' | 'friends' | 'blocked';

/** How your relationship with that person is. With a fine selector: it only changes with theirs. */
export function useFriendshipState(userId: string): FriendshipState {
  return useGatewayStore((state) => {
    const type = state.relationships.find((r) => r.user.id === userId)?.type;
    switch (type) {
      case 'friend':
        return 'friends';
      case 'pending_outgoing':
        return 'sent';
      case 'pending_incoming':
        return 'received';
      case 'blocked':
        return 'blocked';
      default:
        return 'none';
    }
  });
}

/** Add (by their username, like the friends page), accept or cancel. */
export function useChangeFriendship(user: { readonly id: string; readonly username: string }) {
  return useMutation({
    mutationFn: (action: 'add' | 'accept' | 'cancel') =>
      action === 'add'
        ? api.post('/api/v1/users/@me/relationships', { username: user.username })
        : action === 'accept'
          ? api.put(`/api/v1/users/@me/relationships/${user.id}`, { type: 'friend' })
          : api.delete(`/api/v1/users/@me/relationships/${user.id}`),
  });
}

/** Why someone can't be written to by DM, if that's what the error says. */
export type DmClosedReason = 'blocked' | 'friendsOnly' | 'mutualServer';

export function dmClosedReason(error: unknown): DmClosedReason | null {
  if (!(error instanceof ApiRequestError)) return null;
  switch (error.code) {
    case ErrorCode.BLOCKED_BY_USER:
      return 'blocked';
    case ErrorCode.NOT_FRIENDS:
      return 'friendsOnly';
    case ErrorCode.NO_MUTUAL_SERVER:
      return 'mutualServer';
    default:
      return null;
  }
}

/**
 * Since when you've been friends (the date of acceptance, docs/02), or null if you aren't.
 * It comes from the relationship already in memory (READY and `RELATIONSHIP_ADD`): nothing
 * is requested.
 */
export function useFriendsSince(userId: string): string | null {
  return useGatewayStore(
    (state) =>
      state.relationships.find((r) => r.user.id === userId && r.type === 'friend')?.createdAt ??
      null,
  );
}

/**
 * Friendship with someone, seen from their profile (October 2026): adding them without copying
 * their username, cancelling the request, accepting theirs, and why a DM is closed; and the calls
 * the friends page and a person's menu make.
 *
 * @klang/client's, shared with the phone (docs/19).
 */
export {
  changeRelationship,
  dmClosedReason,
  sendFriendRequest,
  useChangeFriendship,
  useFriendsSince,
  useFriendshipState,
  type DmClosedReason,
  type FriendshipState,
  type RelationshipAction,
} from '@klang/client/friendship';

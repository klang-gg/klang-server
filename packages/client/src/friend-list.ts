/**
 * Your friends as the lists show them (docs/19, M1-L): who's online, everyone, the requests
 * (yours and theirs) and who you've blocked, each by name. Pure: the relationships come from the
 * gateway's store (READY and `RELATIONSHIP_ADD`/`_REMOVE`), the presences from its
 * `PRESENCE_UPDATE`s, and nothing here asks for anything.
 */
import type { PresenceStatus, Relationship } from '@klang/shared';

/** What the friends screen shows: one of its tabs. */
export type FriendsView = 'online' | 'all' | 'pending' | 'blocked';

/** A heading in a list, with how many people go under it. */
export type FriendSection = 'online' | 'all' | 'incoming' | 'outgoing' | 'blocked';

export type FriendRow =
  | {
      readonly kind: 'section';
      readonly key: string;
      readonly section: FriendSection;
      readonly count: number;
    }
  | {
      readonly kind: 'person';
      readonly key: string;
      readonly section: FriendSection;
      readonly relationship: Relationship;
    };

/** A person's status now (the store's `usePresence`: invisible already reads as offline). */
type PresenceOf = (user: { id: string; status: PresenceStatus }) => PresenceStatus;

/** Lowercase and without accents: what is typed and a name are compared this way. */
export function searchable(text: string): string {
  const lower = text.toLowerCase();
  try {
    return lower.normalize('NFD').replace(/[̀-ͯ]/g, '');
  } catch {
    return lower;
  }
}

/** Whether a person is someone the "Online" tab shows: connected, however busy. */
function isAround(relationship: Relationship, presenceOf: PresenceOf): boolean {
  const status = presenceOf(relationship.user);
  return status !== 'offline' && status !== 'invisible';
}

/** By name in the reader's language (`compare`), the username breaking ties. */
function byName(compare: (a: string, b: string) => number) {
  return (a: Relationship, b: Relationship): number =>
    compare(a.user.displayName, b.user.displayName) || compare(a.user.username, b.user.username);
}

/**
 * The rows of one tab: a heading with its count and the people under it, by name. "Pending" has
 * two sections, theirs first (what needs an answer) and then yours; a section with nobody isn't
 * shown, and a tab with nobody is empty (the screen says why).
 */
export function friendRows({
  view,
  relationships,
  presenceOf,
  compare,
}: {
  readonly view: FriendsView;
  readonly relationships: readonly Relationship[];
  readonly presenceOf: PresenceOf;
  readonly compare: (a: string, b: string) => number;
}): FriendRow[] {
  const order = byName(compare);
  const pick = (section: FriendSection, test: (r: Relationship) => boolean): FriendRow[] => {
    const people = relationships.filter(test).sort(order);
    if (people.length === 0) return [];
    return [
      { kind: 'section', key: `section:${section}`, section, count: people.length },
      ...people.map((relationship): FriendRow => ({
        kind: 'person',
        key: `${section}:${relationship.user.id}`,
        section,
        relationship,
      })),
    ];
  };
  switch (view) {
    case 'online':
      return pick('online', (r) => r.type === 'friend' && isAround(r, presenceOf));
    case 'all':
      return pick('all', (r) => r.type === 'friend');
    case 'pending':
      return [
        ...pick('incoming', (r) => r.type === 'pending_incoming'),
        ...pick('outgoing', (r) => r.type === 'pending_outgoing'),
      ];
    case 'blocked':
      return pick('blocked', (r) => r.type === 'blocked');
  }
}

/** The friend requests waiting for your answer: the friends button's red number. */
export function incomingRequestCount(relationships: readonly Relationship[]): number {
  let count = 0;
  for (const relationship of relationships) {
    if (relationship.type === 'pending_incoming') count++;
  }
  return count;
}

/**
 * The tab the screen opens on: the requests if someone's waiting for an answer (that's what
 * needs attention, as the web opens), otherwise who's online.
 */
export function initialFriendsView(relationships: readonly Relationship[]): FriendsView {
  return incomingRequestCount(relationships) > 0 ? 'pending' : 'online';
}

/**
 * Your friends whose name or username has what's typed, accents and case aside, by name. An
 * empty search gives them all.
 */
export function searchFriends(
  relationships: readonly Relationship[],
  query: string,
  compare: (a: string, b: string) => number,
): Relationship[] {
  const terms = searchable(query.trim())
    .split(/\s+/)
    .filter((term) => term !== '');
  return relationships
    .filter((relationship) => {
      if (relationship.type !== 'friend') return false;
      if (terms.length === 0) return true;
      const words = searchable(`${relationship.user.displayName} ${relationship.user.username}`);
      return terms.every((term) => words.includes(term));
    })
    .sort(byName(compare));
}

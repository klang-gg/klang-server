import type { PresenceStatus, PublicUser, Relationship, RelationshipType } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  friendRows,
  incomingRequestCount,
  initialFriendsView,
  searchFriends,
  searchable,
  type FriendRow,
} from './friend-list.js';

function person(id: string, displayName: string, status: PresenceStatus = 'offline'): PublicUser {
  return {
    id,
    username: displayName.toLowerCase().replace(/\s+/g, '.'),
    displayName,
    avatarUrl: null,
    bannerUrl: null,
    accentColor: null,
    bio: null,
    isAnonymous: false,
    email: null,
    emailVerified: false,
    status,
    flags: '0',
    overture: null,
    createdAt: new Date(0).toISOString(),
  };
}

const relation = (
  type: RelationshipType,
  id: string,
  name: string,
  status?: PresenceStatus,
): Relationship => ({ type, user: person(id, name, status), createdAt: new Date(0).toISOString() });

const compare = (a: string, b: string): number => a.localeCompare(b, 'en', { sensitivity: 'base' });

/** The store's: the live status if there's one, invisible read as offline. */
function presences(live: Record<string, PresenceStatus>) {
  return (user: { id: string; status: PresenceStatus }): PresenceStatus => {
    const status = live[user.id] ?? user.status;
    return status === 'invisible' ? 'offline' : status;
  };
}

const shape = (rows: readonly FriendRow[]): string[] =>
  rows.map((row) =>
    row.kind === 'section'
      ? `# ${row.section} ${String(row.count)}`
      : `${row.section}: ${row.relationship.user.displayName}`,
  );

const RELATIONSHIPS: readonly Relationship[] = [
  relation('friend', '1', 'Zoe', 'online'),
  relation('friend', '2', 'álvaro', 'idle'),
  relation('friend', '3', 'Bea', 'offline'),
  relation('friend', '4', 'Carla', 'dnd'),
  relation('pending_incoming', '5', 'Dani'),
  relation('pending_outgoing', '6', 'Eva'),
  relation('pending_incoming', '7', 'Ana'),
  relation('blocked', '8', 'Troll'),
];

describe('friendRows', () => {
  it('online: friends connected in any way, by name, under their count', () => {
    const rows = friendRows({
      view: 'online',
      relationships: RELATIONSHIPS,
      presenceOf: presences({}),
      compare,
    });
    expect(shape(rows)).toEqual(['# online 3', 'online: álvaro', 'online: Carla', 'online: Zoe']);
  });

  it('online follows the live presence, not the copy (and invisible is offline)', () => {
    const rows = friendRows({
      view: 'online',
      relationships: RELATIONSHIPS,
      presenceOf: presences({ '1': 'invisible', '3': 'online' }),
      compare,
    });
    expect(shape(rows)).toEqual(['# online 3', 'online: álvaro', 'online: Bea', 'online: Carla']);
  });

  it('all: every friend and only friends', () => {
    const rows = friendRows({
      view: 'all',
      relationships: RELATIONSHIPS,
      presenceOf: presences({}),
      compare,
    });
    expect(shape(rows)).toEqual(['# all 4', 'all: álvaro', 'all: Bea', 'all: Carla', 'all: Zoe']);
  });

  it('pending: theirs first, then yours, each with its heading', () => {
    const rows = friendRows({
      view: 'pending',
      relationships: RELATIONSHIPS,
      presenceOf: presences({}),
      compare,
    });
    expect(shape(rows)).toEqual([
      '# incoming 2',
      'incoming: Ana',
      'incoming: Dani',
      '# outgoing 1',
      'outgoing: Eva',
    ]);
  });

  it('pending without outgoing requests has no empty heading', () => {
    const rows = friendRows({
      view: 'pending',
      relationships: RELATIONSHIPS.filter((r) => r.type !== 'pending_outgoing'),
      presenceOf: presences({}),
      compare,
    });
    expect(shape(rows)).toEqual(['# incoming 2', 'incoming: Ana', 'incoming: Dani']);
  });

  it('blocked, and an empty tab is empty', () => {
    expect(
      shape(
        friendRows({
          view: 'blocked',
          relationships: RELATIONSHIPS,
          presenceOf: presences({}),
          compare,
        }),
      ),
    ).toEqual(['# blocked 1', 'blocked: Troll']);
    expect(
      friendRows({ view: 'all', relationships: [], presenceOf: presences({}), compare }),
    ).toEqual([]);
  });

  it('keys are unique and stable per person and section', () => {
    const rows = friendRows({
      view: 'pending',
      relationships: RELATIONSHIPS,
      presenceOf: presences({}),
      compare,
    });
    const keys = rows.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('incoming:7');
  });

  it('the same name is ordered by username', () => {
    const twins = [relation('friend', '1', 'Sam'), relation('friend', '2', 'Sam')].map((r, i) => ({
      ...r,
      user: { ...r.user, username: i === 0 ? 'sam.z' : 'sam.a' },
    }));
    const rows = friendRows({
      view: 'all',
      relationships: twins,
      presenceOf: presences({}),
      compare,
    });
    expect(
      rows.flatMap((row) => (row.kind === 'person' ? [row.relationship.user.username] : [])),
    ).toEqual(['sam.a', 'sam.z']);
  });
});

describe('incoming requests', () => {
  it('counts only the requests waiting for you', () => {
    expect(incomingRequestCount(RELATIONSHIPS)).toBe(2);
    expect(incomingRequestCount([])).toBe(0);
  });

  it('the screen opens on the requests when someone is waiting, otherwise on who is online', () => {
    expect(initialFriendsView(RELATIONSHIPS)).toBe('pending');
    expect(initialFriendsView(RELATIONSHIPS.filter((r) => r.type !== 'pending_incoming'))).toBe(
      'online',
    );
  });
});

describe('searchFriends', () => {
  it('finds friends by name or username, accents and case aside, by name', () => {
    const names = (query: string): string[] =>
      searchFriends(RELATIONSHIPS, query, compare).map((r) => r.user.displayName);
    expect(names('')).toEqual(['álvaro', 'Bea', 'Carla', 'Zoe']);
    expect(names('ALVA')).toEqual(['álvaro']);
    expect(names('  a ')).toEqual(['álvaro', 'Bea', 'Carla']);
    // Only friends: a request or a block never shows in the picker.
    expect(names('dani')).toEqual([]);
    expect(names('troll')).toEqual([]);
  });

  it('every word typed must be there', () => {
    const named = [relation('friend', '1', 'Maria Jose'), relation('friend', '2', 'Maria')];
    expect(searchFriends(named, 'jose maria', compare).map((r) => r.user.id)).toEqual(['1']);
  });

  it('searchable drops case and accents', () => {
    expect(searchable('ÁÉÍÓÚ ñ')).toBe('aeiou n');
  });
});

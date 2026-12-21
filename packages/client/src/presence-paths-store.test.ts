import type { GuildMembersChunkPayload, ReadyPayload } from '@klang/protocol';
import type { Activity, CustomStatus, PresenceStatus, PublicUser, Server } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { useGatewayStore, type PrivateChannel } from './gateway-store.js';

/**
 * "Who can see your status" on the client (Klang 0.0.28, R6; docs/03, who sees your status):
 * the store keeps each person's presence per path and shows the most visible. The gateway sends
 * each path what it may see, so a friend who shares a server gets you `online` through the friend
 * path and `offline` through the server's (with "only friends"), in either order.
 */
const ME = '1';
const FRIEND = '2';
const SERVER = '100';
const OTHER_SERVER = '101';
const GROUP = '300';

const hades: Activity = { name: 'Hades', gameId: null, startedAt: '2026-11-27T10:00:00.000Z' };
const holidays: CustomStatus = {
  text: 'On holiday',
  emoji: { name: '🏖️' },
  expiresAt: null,
};

const state = () => useGatewayStore.getState();
const shown = (id: string) => state().presences[id];

function ready(people: { id: string; status: PresenceStatus }[], extra: object = {}): void {
  state().onReady({
    user: { id: ME, status: 'online' },
    settings: {},
    relationships: people.map((person) => ({
      user: person,
      type: 'friend',
      createdAt: '2026-11-01T00:00:00.000Z',
    })),
    privateChannels: [],
    readStates: [],
    guilds: [],
    voiceStates: [],
    calls: [],
    ...extra,
  } as unknown as ReadyPayload);
}

function chunk(guildId: string, members: { id: string; status: PresenceStatus }[]): void {
  state().onMembersChunk({
    guildId,
    members: members.map((member) => ({
      guildId,
      user: { id: member.id, status: member.status } as unknown as PublicUser,
      roleIds: [],
      nickname: null,
      joinedAt: '2026-11-01T00:00:00.000Z',
      communicationDisabledUntil: null,
    })),
    nextCursor: null,
    query: null,
    nonce: null,
  } as unknown as GuildMembersChunkPayload);
}

beforeEach(() => {
  state().reset();
  useGatewayStore.setState({
    user: { id: ME, status: 'online' } as unknown as PublicUser,
    servers: [
      { id: SERVER, memberCount: 3, channels: [] } as unknown as Server,
      { id: OTHER_SERVER, memberCount: 3, channels: [] } as unknown as Server,
    ],
  });
});

describe('one presence per path, the most visible shown', () => {
  it('"only friends": the friend path says online and the server offline, in either order', () => {
    state().onPresence(FRIEND, 'online', hades, []);
    state().onPresence(FRIEND, 'offline', null, [SERVER]);
    expect(shown(FRIEND)).toBe('online');
    expect(state().activities[FRIEND]).toEqual(hades);

    state().onPresence(FRIEND, 'offline', null, [SERVER]);
    state().onPresence(FRIEND, 'idle', null, []);
    expect(shown(FRIEND)).toBe('idle');
  });

  it('"only servers": the server says it and the friend path and DMs say offline', () => {
    state().onPresence(FRIEND, 'dnd', hades, [SERVER], holidays);
    state().onPresence(FRIEND, 'offline', null, []);
    state().onPresence(FRIEND, 'offline', null, ['200']);
    expect(shown(FRIEND)).toBe('dnd');
    expect(state().activities[FRIEND]).toEqual(hades);
    expect(state().presencePaths[FRIEND]?.[`guild:${SERVER}`]?.customStatus).toEqual(holidays);
  });

  it('when every path says offline, offline, with neither game nor custom status', () => {
    state().onPresence(FRIEND, 'online', hades, [SERVER], holidays);
    state().onPresence(FRIEND, 'offline', hades, [SERVER], holidays);
    expect(shown(FRIEND)).toBe('offline');
    expect(state().activities[FRIEND]).toBeUndefined();
    // An offline path carries nothing, whatever the event says.
    expect(state().presencePaths[FRIEND]?.[`guild:${SERVER}`]).toEqual({
      status: 'offline',
      activity: null,
      customStatus: null,
    });
  });

  it('without `activity` or `customStatus` in the event (an old gateway), that path keeps them', () => {
    state().onPresence(FRIEND, 'online', hades, [SERVER], holidays);
    state().onPresence(FRIEND, 'idle', undefined, [SERVER]);
    expect(shown(FRIEND)).toBe('idle');
    expect(state().activities[FRIEND]).toEqual(hades);
    expect(state().presencePaths[FRIEND]?.[`guild:${SERVER}`]?.customStatus).toEqual(holidays);
  });
});

describe('the READY is a seed, computed for you', () => {
  it('a members page (a snapshot) does not drop it; a live change does', () => {
    ready([{ id: FRIEND, status: 'online' }]);
    expect(shown(FRIEND)).toBe('online');

    // "Only friends": the server's page says offline, and the seed still wins.
    chunk(SERVER, [{ id: FRIEND, status: 'offline' }]);
    expect(shown(FRIEND)).toBe('online');

    // They go offline: the live change goes to every path at once, and drops the seed.
    state().onPresence(FRIEND, 'offline', null, []);
    state().onPresence(FRIEND, 'offline', null, [SERVER]);
    expect(shown(FRIEND)).toBe('offline');
    expect(state().presencePaths[FRIEND]).not.toHaveProperty('seed');
  });

  it('a new READY starts again from scratch', () => {
    state().onPresence(FRIEND, 'online', null, [SERVER]);
    ready([{ id: FRIEND, status: 'offline' }]);
    expect(state().presencePaths[FRIEND]).toEqual({
      seed: { status: 'offline', activity: null, customStatus: null },
    });
    expect(shown(FRIEND)).toBe('offline');
  });

  it('brings games and custom statuses with the seed; nobody seeds themselves', () => {
    ready([{ id: FRIEND, status: 'online' }], {
      activities: [{ userId: FRIEND, ...hades }],
      customStatuses: [{ userId: FRIEND, ...holidays }],
    });
    expect(state().activities[FRIEND]).toEqual(hades);
    expect(state().presencePaths[FRIEND]?.['seed']?.customStatus).toEqual(holidays);
    expect(state().presencePaths[ME]).toBeUndefined();
    expect(shown(ME)).toBe('online');
  });
});

describe('a path stops counting when you stop sharing it', () => {
  it('leaving a server drops its path for everyone', () => {
    state().onPresence(FRIEND, 'online', hades, [SERVER]);
    state().onPresence('3', 'offline', null, []);
    state().onPresence('3', 'idle', null, [SERVER]);
    state().onGuildDelete(SERVER);
    expect(shown(FRIEND)).toBe('offline');
    expect(state().activities[FRIEND]).toBeUndefined();
    expect(shown('3')).toBe('offline');
    expect(state().presencePaths[FRIEND]).toBeUndefined();
  });

  it('someone leaving a server drops only their path there', () => {
    state().onPresence(FRIEND, 'online', null, [SERVER]);
    state().onPresence(FRIEND, 'online', null, [OTHER_SERVER]);
    state().onMemberRemove(SERVER, FRIEND);
    expect(Object.keys(state().presencePaths[FRIEND] ?? {})).toEqual([`guild:${OTHER_SERVER}`]);
    // Otherwise a stale "online" there would win over their later "offline" elsewhere.
    state().onMemberRemove(OTHER_SERVER, FRIEND);
    expect(shown(FRIEND)).toBe('offline');
  });

  it('no longer friends: the friend path goes', () => {
    state().onRelationshipAdd({
      user: { id: FRIEND, status: 'offline' } as unknown as PublicUser,
      type: 'friend',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    state().onPresence(FRIEND, 'online', null, []);
    state().onPresence(FRIEND, 'offline', null, [SERVER]);
    state().onRelationshipRemove(FRIEND);
    expect(shown(FRIEND)).toBe('offline');
    expect(Object.keys(state().presencePaths[FRIEND] ?? {})).toEqual([`guild:${SERVER}`]);
  });

  it('leaving a group, or someone leaving it, drops its path', () => {
    const group = (recipients: string[]): PrivateChannel => ({
      guildId: GROUP,
      channelId: '301',
      type: 'group',
      name: null,
      iconUrl: null,
      ownerId: ME,
      recipients: recipients.map((id) => ({ id, status: 'offline' }) as unknown as PublicUser),
      lastMessageId: null,
    });
    useGatewayStore.setState({ privateChannels: [group([FRIEND, '3'])] });
    state().onPresence(FRIEND, 'online', null, [GROUP]);
    state().onPresence('3', 'online', null, [GROUP]);

    state().onChannelUpdate(group(['3']));
    expect(shown(FRIEND)).toBe('offline');
    expect(shown('3')).toBe('online');

    state().onPresenceGuildGone(GROUP);
    expect(shown('3')).toBe('offline');
  });
});

describe('yourself', () => {
  it('your own channel brings your chosen status; what the paths say of you is not yours', () => {
    state().onPresence(ME, 'dnd', null, [SERVER, OTHER_SERVER]);
    expect(state().user?.status).toBe('dnd');
    // "Only friends": your servers' channels say you're offline. Your card doesn't.
    state().onPresence(ME, 'offline', null, [SERVER]);
    expect(state().user?.status).toBe('dnd');
    expect(state().presencePaths[ME]).toBeUndefined();
  });

  it('a members page does not change yours', () => {
    chunk(SERVER, [{ id: ME, status: 'offline' }]);
    expect(shown(ME)).not.toBe('offline');
  });
});

describe('fine selectors', () => {
  it('a path that changes nothing visible repaints nobody', () => {
    state().onPresence(FRIEND, 'online', hades, []);
    const presences = state().presences;
    const activities = state().activities;
    // The server path says offline: what's shown of them is still the friend path's.
    state().onPresence(FRIEND, 'offline', null, [SERVER]);
    expect(state().presences).toBe(presences);
    expect(state().activities).toBe(activities);
  });

  it("someone else's change keeps this person's objects", () => {
    state().onPresence(FRIEND, 'online', hades, []);
    const game = state().activities[FRIEND];
    state().onPresence('3', 'idle', { ...hades, name: 'Celeste' }, [SERVER]);
    expect(state().activities[FRIEND]).toBe(game);
  });
});

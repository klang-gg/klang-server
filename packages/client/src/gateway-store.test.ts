import type {
  GuildMember,
  PublicUser,
  Relationship,
  Server,
  UserSettingsPayload,
  VoiceState,
} from '@klang/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_RAIL_PRIVATE_CHANNELS,
  customStatusOf,
  visibleMentions,
  liveProfile,
  unreadPrivateChannels,
  whoIsTyping,
  withoutExpiredTyping,
  useGatewayStore,
  type UnreadPrivateChannel,
  type PrivateChannel,
  type ReadState,
} from './gateway-store.js';

/** An unread private conversation, typed so that renaming its fields follows here too. */
const unread = (channelId: string, messages: number): UnreadPrivateChannel => ({
  channelId,
  messages,
});

const SERVER = '100';
const ME = '1';

function member(id: string): GuildMember {
  return {
    guildId: SERVER,
    user: { id, username: `p${id}`, displayName: null, avatarUrl: null, status: 'online' },
    roles: [],
    nick: null,
    joinedAt: new Date(0).toISOString(),
  } as unknown as GuildMember;
}

const memberCount = (): number =>
  useGatewayStore.getState().servers.find((s) => s.id === SERVER)?.memberCount ?? -1;

/**
 * The server's member counter moves with loose events on top of the number the GUILD_CREATE
 * brought. If an event that isn't a join raises it, the number inflates and doesn't add up
 * again until reconnecting.
 */
describe('member counter', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      user: { id: ME } as unknown as PublicUser,
      servers: [{ id: SERVER, memberCount: 3 } as unknown as Server],
      members: {},
    });
  });

  it('a join adds once, even if it arrives repeated', () => {
    const { onMemberUpsert } = useGatewayStore.getState();
    onMemberUpsert(member('2'), true);
    onMemberUpsert(member('2'), true);
    expect(memberCount()).toBe(4);
  });

  it('a role change of someone not loaded is nobody new', () => {
    useGatewayStore.getState().onMemberUpsert(member('2'), false);
    expect(memberCount()).toBe(3);
  });

  it('my own join already comes counted in my GUILD_CREATE', () => {
    useGatewayStore.getState().onMemberUpsert(member(ME), true);
    expect(memberCount()).toBe(3);
  });

  it('a leave subtracts', () => {
    useGatewayStore.getState().onMemberRemove(SERVER, '2');
    expect(memberCount()).toBe(2);
  });

  it('a member event is never a presence (R6): neither over a known one nor for a new one', () => {
    // The member arrives with whatever the API put in the copy, not the effective one, and the API
    // doesn't know who may see it (docs/03): only the gateway's paths say it.
    useGatewayStore.setState({ presences: { '2': 'offline' } });
    useGatewayStore.getState().onMemberUpsert(member('2'), false);
    expect(useGatewayStore.getState().presences['2']).toBe('offline');

    useGatewayStore.getState().onMemberUpsert(member('3'), true);
    expect(useGatewayStore.getState().presences['3']).toBeUndefined();
  });
});

function privateChannel(channelId: string, lastMessageId: string | null): PrivateChannel {
  return {
    guildId: `g${channelId}`,
    channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    recipients: [],
    lastMessageId,
  };
}

const read = (lastReadMessageId: string | null, mentionCount = 0): ReadState => ({
  lastReadMessageId,
  mentionCount,
});

/**
 * What shows on the rail below the direct messages: the private conversations with something
 * unread, the most recent first, without the open one and with a cap.
 */
describe('unread private conversations on the rail', () => {
  it('only those that have something unread, with their number', () => {
    const channels = [
      privateChannel('1', '10'),
      privateChannel('2', '20'),
      privateChannel('3', null),
    ];
    const readStates = { '1': read('10'), '2': read('15', 3) };
    expect(unreadPrivateChannels(channels, readStates)).toEqual([unread('2', 3)]);
  });

  it('having never read anything also counts', () => {
    expect(unreadPrivateChannels([privateChannel('1', '10')], {})).toEqual([unread('1', 0)]);
  });

  it('the most recent first, comparing snowflakes of different length', () => {
    // As text, '9' > '10': that's why it's compared with BigInt.
    const channels = [
      privateChannel('1', '9'),
      privateChannel('2', '10'),
      privateChannel('3', '100'),
    ];
    expect(unreadPrivateChannels(channels, {}).map((p) => p.channelId)).toEqual(['3', '2', '1']);
  });

  it('the open conversation does not show: it is being read', () => {
    const channels = [privateChannel('1', '10'), privateChannel('2', '20')];
    expect(unreadPrivateChannels(channels, {}, '2').map((p) => p.channelId)).toEqual(['1']);
  });

  it('with more than fit, the most recent ones', () => {
    const channels = Array.from({ length: MAX_RAIL_PRIVATE_CHANNELS + 3 }, (_, i) =>
      privateChannel(String(i + 1), String((i + 1) * 10)),
    );
    const shown = unreadPrivateChannels(channels, {});
    expect(shown).toHaveLength(MAX_RAIL_PRIVATE_CHANNELS);
    expect(shown[0]?.channelId).toBe(String(MAX_RAIL_PRIVATE_CHANNELS + 3));
  });
});

/** In private each message from someone else adds up, as the API adds it up, and reading resets it. */
describe('private messages counter', () => {
  beforeEach(() => {
    useGatewayStore.setState({ privateChannels: [privateChannel('1', '10')], readStates: {} });
  });

  const readState = (): ReadState | undefined => useGatewayStore.getState().readStates['1'];

  it('each message from someone else adds one, and reading empties it', () => {
    const { onMessage, onRead } = useGatewayStore.getState();
    onMessage('1', '11', false);
    onMessage('1', '12', false);
    expect(readState()).toEqual({ lastReadMessageId: null, mentionCount: 2 });
    onRead('1', '12');
    expect(readState()).toEqual({ lastReadMessageId: '12', mentionCount: 0 });
  });

  it('reading something older does not move back what was read', () => {
    const { onMessage, onRead } = useGatewayStore.getState();
    onMessage('1', '13', true);
    // The last one visible is 12: 13 was removed from the list, but it was already read.
    onRead('1', '12');
    expect(readState()).toEqual({ lastReadMessageId: '13', mentionCount: 0 });
  });

  it('mine is taken as read, and a system notice does not add up', () => {
    const { onMessage } = useGatewayStore.getState();
    onMessage('1', '11', false);
    onMessage('1', '12', false, false);
    expect(readState()?.mentionCount).toBe(1);
    onMessage('1', '13', true);
    expect(readState()).toEqual({ lastReadMessageId: '13', mentionCount: 0 });
  });
});

/**
 * "Mark unread" (docs/02, `read_states`): the pointer goes back as it comes, with the
 * counter it brings, and the channel is held unread until it's read or written in.
 */
describe('marking unread', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      privateChannels: [privateChannel('1', '20')],
      readStates: { '1': { lastReadMessageId: '20', mentionCount: 0 } },
      unreadMarks: {},
    });
  });

  const state = () => useGatewayStore.getState();

  it('goes back (unlike reading) and holds the channel', () => {
    state().onManualUnread('1', '14', 3);
    expect(state().readStates['1']).toEqual({ lastReadMessageId: '14', mentionCount: 3 });
    expect(state().unreadMarks).toEqual({ '1': '14' });
    // The API's answer with the same thing (or its ack's echo) repaints nothing.
    const before = state();
    state().onManualUnread('1', '14', 3);
    expect(state()).toBe(before);
  });

  it('what arrives meanwhile still adds up, and is held', () => {
    state().onManualUnread('1', '14', 1);
    state().onMessage('1', '21', false);
    expect(state().readStates['1']).toEqual({ lastReadMessageId: '14', mentionCount: 2 });
    expect(state().unreadMarks).toEqual({ '1': '14' });
  });

  it('writing or reading lets go of it', () => {
    state().onManualUnread('1', '14', 1);
    state().onMessage('1', '21', true);
    expect(state().unreadMarks).toEqual({});
    expect(state().readStates['1']).toEqual({ lastReadMessageId: '21', mentionCount: 0 });

    state().onManualUnread('1', '14', 1);
    state().onRead('1', '21');
    expect(state().unreadMarks).toEqual({});
  });

  it('letting go keeps it unread; releasing one that isn’t held touches nothing', () => {
    state().onManualUnread('1', '14', 2);
    state().releaseUnreadMark('1');
    expect(state().unreadMarks).toEqual({});
    expect(state().readStates['1']).toEqual({ lastReadMessageId: '14', mentionCount: 2 });
    const before = state();
    state().releaseUnreadMark('1');
    expect(state()).toBe(before);
  });
});

/**
 * Closing a DM (docs/02, closing a DM): it leaves the list and the rail, but what it had
 * unread is kept for when it comes back. Meanwhile, it doesn't count in the desktop number.
 */
describe('a closed DM', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      servers: [{ id: SERVER, channels: [{ id: '50' }] } as unknown as Server],
      privateChannels: [privateChannel('1', '10'), privateChannel('2', '20')],
      readStates: { '1': read('5', 2), '2': read('15', 1), '50': read('40', 4) },
    });
  });

  it('does not show on the rail nor count, and when it comes back the previous counts', () => {
    const state = () => useGatewayStore.getState();
    expect(visibleMentions(state())).toBe(7);

    state().onChannelDelete('1');
    expect(unreadPrivateChannels(state().privateChannels, state().readStates)).toEqual([
      unread('2', 1),
    ]);
    // Its read state stays, but it calls for nothing while it's closed.
    expect(state().readStates['1']).toEqual(read('5', 2));
    expect(visibleMentions(state())).toBe(5);

    // It comes back (its CHANNEL_CREATE) and the message that reopens it arrives: the previous and the new.
    state().onChannelCreate(privateChannel('1', '10'));
    state().onMessage('1', '11', false);
    expect(state().readStates['1']).toEqual(read('5', 3));
    expect(visibleMentions(state())).toBe(8);
  });
});

/**
 * Your status. Through your channel you get the one you've chosen (also "invisible"), and
 * through the servers, what the others see of you: if you're invisible, "offline". Your card
 * has to keep saying "Invisible" while you use it.
 */
describe('your status', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      user: { id: ME, status: 'online' } as unknown as PublicUser,
      presences: {},
    });
  });

  const myStatus = () => useGatewayStore.getState().user?.status;

  it('the one you choose is painted at once', () => {
    useGatewayStore.getState().onOwnStatus('dnd');
    expect(myStatus()).toBe('dnd');
    expect(useGatewayStore.getState().presences[ME]).toBe('dnd');
  });

  it('the one you choose in another tab also arrives here, invisible included', () => {
    useGatewayStore.getState().onPresence(ME, 'invisible');
    expect(myStatus()).toBe('invisible');
  });

  it('"offline" is what the others see: your card does not change', () => {
    useGatewayStore.getState().onOwnStatus('invisible');
    useGatewayStore.getState().onPresence(ME, 'offline');
    expect(myStatus()).toBe('invisible');
  });

  it('the others’ goes to their presences and does not touch you', () => {
    useGatewayStore.getState().onPresence('2', 'idle');
    expect(useGatewayStore.getState().presences['2']).toBe('idle');
    expect(myStatus()).toBe('online');
  });
});

/**
 * Your settings changed in another session (USER_SETTINGS_UPDATE): they're set whole, and it's
 * from here that what has to change at once reads them (the language, the theme, voice).
 */
describe('settings from another session', () => {
  it('replace the ones there were, language included', () => {
    const before = { userId: ME, theme: 'dark', locale: null } as unknown as UserSettingsPayload;
    useGatewayStore.setState({ settings: before });
    const now = { ...before, locale: 'ja' } as UserSettingsPayload;
    useGatewayStore.getState().onSettings(now);
    expect(useGatewayStore.getState().settings).toMatchObject(now);
  });

  it('going back to "like the device" is a null, not a gap', () => {
    useGatewayStore.getState().onSettings({
      userId: ME,
      locale: null,
    } as unknown as UserSettingsPayload);
    expect(useGatewayStore.getState().settings?.locale).toBeNull();
  });
});

function user(id: string, changes: Partial<PublicUser> = {}): PublicUser {
  return {
    id,
    username: `u${id}`,
    displayName: `Persona ${id}`,
    avatarUrl: null,
    bannerUrl: null,
    accentColor: null,
    bio: null,
    isAnonymous: false,
    email: null,
    emailVerified: false,
    status: 'online',
    flags: '0',
    overture: null,
    createdAt: new Date(0).toISOString(),
    ...changes,
  };
}

/**
 * The live profile (docs/03): messages, members and friends keep a copy of each person from
 * the moment they loaded, and what's painted is that copy with their current profile on top.
 */
describe('live profiles', () => {
  beforeEach(() => {
    useGatewayStore.setState({ user: user(ME, { email: 'me@example.com' }), profiles: {} });
  });

  const profiles = () => useGatewayStore.getState().profiles;

  it('another person’s USER_PROFILE_UPDATE goes on top of their old copy', () => {
    const oldCopy = user('2');
    useGatewayStore
      .getState()
      .onProfile(user('2', { displayName: 'Ana', avatarUrl: 'https://x/a.png', bio: 'Hola' }));

    const live = liveProfile(oldCopy);
    expect(live).toMatchObject({ displayName: 'Ana', avatarUrl: 'https://x/a.png', bio: 'Hola' });
    // What isn't profile still comes from the copy: the presence goes its own way.
    expect(live.status).toBe('online');
  });

  it('repeated (it arrives once per guild) does not change the state: nobody repaints', () => {
    const { onProfile } = useGatewayStore.getState();
    onProfile(user('2', { displayName: 'Ana' }));
    const before = useGatewayStore.getState();
    onProfile(user('2', { displayName: 'Ana' }));
    expect(useGatewayStore.getState()).toBe(before);
  });

  it('one person’s does not touch another’s entry', () => {
    const { onProfile } = useGatewayStore.getState();
    onProfile(user('2', { displayName: 'Ana' }));
    const anas = profiles()['2'];
    onProfile(user('3', { displayName: 'Luis' }));
    expect(profiles()['2']).toBe(anas);
    expect(profiles()['3']?.displayName).toBe('Luis');
  });

  it('keeps neither the email nor the status of anyone', () => {
    useGatewayStore.getState().onProfile(user('2', { email: 'ana@example.com' }));
    expect(profiles()['2']).not.toHaveProperty('email');
    expect(profiles()['2']).not.toHaveProperty('status');
  });

  it('your USER_UPDATE goes to your user and your live profile: your old messages change', () => {
    const myOldCopy = user(ME);
    useGatewayStore
      .getState()
      .onUserUpdate(user(ME, { displayName: 'New me', email: 'me@example.com' }));
    expect(useGatewayStore.getState().user?.email).toBe('me@example.com');
    expect(liveProfile(myOldCopy).displayName).toBe('New me');
  });

  it('with nothing on top, the copy comes out as is (the same reference)', () => {
    const copy = user('2');
    expect(liveProfile(copy)).toBe(copy);
    useGatewayStore.getState().onProfile(user('2'));
    expect(liveProfile(copy)).toBe(copy);
  });

  it('a new READY does not empty it, and brings whoever it carries up to date', () => {
    const { onProfile, onReady } = useGatewayStore.getState();
    onProfile(user('2', { displayName: 'Ana' }));
    onProfile(user('3', { displayName: 'Luis' }));
    onReady({
      sessionId: 's',
      resumeUrl: 'ws://x',
      user: user(ME),
      settings: {} as never,
      relationships: [
        { user: user('3', { displayName: 'Luis B' }), type: 'friend', createdAt: '' },
      ],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
      privateChannels: [],
      subscription: null,
      unreadNotifications: 0,
      pendingWarnings: [],
      activities: [],
      mutes: [],
      pinnedConversations: [],
    });
    expect(profiles()['2']?.displayName).toBe('Ana');
    expect(profiles()['3']?.displayName).toBe('Luis B');
  });
});

/**
 * What each one is playing: a separate map, which keeps the object of whoever doesn't change.
 * It's what lets each row subscribe to its game without repainting the whole list.
 */
describe('what each one is playing', () => {
  const valorant = { name: 'VALORANT', gameId: '1', startedAt: '2026-10-10T10:00:00.000Z' };
  const minecraft = { name: 'Minecraft', gameId: null, startedAt: '2026-10-10T11:00:00.000Z' };
  const games = () => useGatewayStore.getState().activities;

  beforeEach(() => {
    useGatewayStore.setState({
      user: { id: ME, status: 'online' } as unknown as PublicUser,
      presences: {},
      activities: {},
      members: {},
      membersCursor: {},
    });
  });

  it('arrives with the presence, goes when leaving it or disconnecting', () => {
    const { onPresence } = useGatewayStore.getState();
    onPresence('2', 'online', valorant);
    expect(games()['2']).toEqual(valorant);

    onPresence('2', 'online', null);
    expect(games()['2']).toBeUndefined();

    onPresence('2', 'idle', minecraft);
    onPresence('2', 'offline', minecraft);
    expect(games()['2']).toBeUndefined();
  });

  it('without `activity` in the event (an old gateway), the game is not touched', () => {
    useGatewayStore.getState().onPresence('2', 'online', valorant);
    useGatewayStore.getState().onPresence('2', 'idle');
    expect(games()['2']).toEqual(valorant);
    expect(useGatewayStore.getState().presences['2']).toBe('idle');
  });

  it('the same game again changes nothing: neither the map nor its object', () => {
    useGatewayStore.getState().onPresence('2', 'online', valorant);
    const before = games();
    useGatewayStore.getState().onPresence('2', 'online', { ...valorant });
    expect(games()).toBe(before);

    // Another one that changes doesn't touch the first one's object.
    useGatewayStore.getState().onPresence('3', 'online', minecraft);
    expect(games()['2']).toBe(before['2']);
  });

  it('your game, the one your desktop app shares, is also kept; invisible does not erase it', () => {
    useGatewayStore.getState().onPresence(ME, 'online', valorant);
    expect(games()[ME]).toEqual(valorant);
    // What the others see of you while invisible isn't yours.
    useGatewayStore.getState().onPresence(ME, 'offline', null);
    expect(games()[ME]).toEqual(valorant);
  });

  it('the READY replaces them whole', () => {
    useGatewayStore.getState().onPresence('9', 'online', minecraft);
    useGatewayStore.getState().onReady({
      user: { id: ME, status: 'online' },
      settings: {},
      relationships: [
        { user: { id: '2', status: 'online' }, type: 'friend', createdAt: '2026-10-10T10:00:00Z' },
      ],
      privateChannels: [],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
      activities: [{ userId: '2', ...valorant }],
    } as unknown as Parameters<ReturnType<typeof useGatewayStore.getState>['onReady']>[0]);
    expect(games()).toEqual({ '2': valorant });
  });

  it('a page of members sets theirs and removes those of whoever no longer plays', () => {
    const { onPresence, onMembersChunk } = useGatewayStore.getState();
    onPresence('2', 'online', minecraft);
    onPresence('4', 'online', minecraft);
    onMembersChunk({
      guildId: SERVER,
      members: [member('2'), member('3')],
      nextCursor: null,
      query: null,
      nonce: null,
      activities: [{ userId: '3', ...valorant }],
    });
    expect(games()).toEqual({ '3': valorant, '4': minecraft });
  });
});

/**
 * "Is typing" has to turn off as soon as the message arrives: otherwise, the notice stayed for
 * up to 8 s over the already-sent message.
 */
describe('typing', () => {
  const CHANNEL = '300';

  beforeEach(() => {
    useGatewayStore.setState({ typing: {} });
  });

  it('someone’s message removes their notice and leaves the others’', () => {
    const { onTyping, stopTyping } = useGatewayStore.getState();
    onTyping(CHANNEL, '2');
    onTyping(CHANNEL, '3');

    stopTyping(CHANNEL, '2');

    expect(useGatewayStore.getState().typing[CHANNEL]?.map((entry) => entry.userId)).toEqual(['3']);
  });

  it('a message from someone who was not typing does not change the state', () => {
    // One arrives for each message: creating new state would repaint all the lines.
    useGatewayStore.getState().onTyping(CHANNEL, '3');
    const before = useGatewayStore.getState().typing;

    useGatewayStore.getState().stopTyping(CHANNEL, '2');
    useGatewayStore.getState().stopTyping('other', '2');

    expect(useGatewayStore.getState().typing).toBe(before);
  });

  it('whoever keeps typing stays in their place: the faces in the row do not dance', () => {
    const { onTyping } = useGatewayStore.getState();
    onTyping(CHANNEL, '2');
    onTyping(CHANNEL, '3');
    onTyping(CHANNEL, '2');

    expect(useGatewayStore.getState().typing[CHANNEL]?.map((entry) => entry.userId)).toEqual([
      '2',
      '3',
    ]);
  });
});

/**
 * What the conversation line and the row in the lists show (docs/08, typing in
 * lists): never your own notice, nor that of whoever you have blocked, nor an expired one.
 */
describe('who is typing', () => {
  const NOW = 1_000_000;
  const valid = NOW + 1_000;
  const blocked = (id: string): Relationship =>
    ({ type: 'blocked', user: { id } }) as unknown as Relationship;
  const friend = (id: string): Relationship =>
    ({ type: 'friend', user: { id } }) as unknown as Relationship;

  it('without you, without the blocked and without the expired, in the order they started', () => {
    const entries = [
      { userId: '4', until: valid },
      { userId: ME, until: valid },
      { userId: '5', until: valid },
      { userId: '6', until: NOW },
      { userId: '7', until: valid },
    ];

    expect(whoIsTyping(entries, ME, [blocked('5'), friend('7')], NOW)).toEqual(['4', '7']);
  });

  it('with nobody, always the same empty list: a selector cannot create a new one', () => {
    const nobody = whoIsTyping(undefined, ME, [], NOW);
    expect(nobody).toEqual([]);
    expect(whoIsTyping([], ME, [], NOW)).toBe(nobody);
    expect(whoIsTyping([{ userId: ME, until: valid }], ME, [], NOW)).toBe(nobody);
  });

  it('removing the expired does not touch the channels that do not change', () => {
    const remaining = [{ userId: '4', until: valid }];
    const typing = {
      a: remaining,
      b: [{ userId: '5', until: NOW }],
      c: [
        { userId: '6', until: NOW - 1 },
        { userId: '7', until: valid },
      ],
    };

    const after = withoutExpiredTyping(typing, NOW);
    expect(after).toEqual({ a: remaining, c: [{ userId: '7', until: valid }] });
    expect(after['a']).toBe(remaining);
    // With nothing expired, the same object: there is no new state and nothing repaints.
    expect(withoutExpiredTyping({ a: remaining }, NOW)).toEqual({ a: remaining });
    const same = { a: remaining };
    expect(withoutExpiredTyping(same, NOW)).toBe(same);
  });
});

/**
 * The notice expires by itself, also in the row of a conversation that isn't open: a timer
 * removes it from the store, not the conversation line (which used to keep the count, and
 * outside it the notice stayed on).
 */
describe('typing expires by itself', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useGatewayStore.setState({ typing: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('after 6.5 s it leaves the store, and extending it delays that', () => {
    const { onTyping } = useGatewayStore.getState();
    onTyping('a', '2');
    onTyping('b', '3');

    vi.advanceTimersByTime(4_000);
    onTyping('a', '2');
    vi.advanceTimersByTime(3_000);
    // The one in "b" has expired; the one in "a" was extended at 4 s.
    expect(useGatewayStore.getState().typing).toEqual({
      a: [{ userId: '2', until: expect.any(Number) as number }],
    });

    vi.advanceTimersByTime(4_000);
    expect(useGatewayStore.getState().typing).toEqual({});
  });
});

/**
 * A voice channel's status arrives loose (`VOICE_CHANNEL_STATUS_UPDATE`) and is applied to that
 * channel and nothing else; without a status, the channel is left without the field, as it
 * comes from the READY.
 */
describe('voice channel status', () => {
  const channels = [
    { id: '10', guildId: SERVER, type: 'voice', name: 'Charla' },
    { id: '11', guildId: SERVER, type: 'text', name: 'general' },
  ];
  const channel = (id: string) =>
    useGatewayStore
      .getState()
      .servers.find((s) => s.id === SERVER)
      ?.channels.find((c) => c.id === id);

  beforeEach(() => {
    useGatewayStore.setState({
      servers: [{ id: SERVER, channels } as unknown as Server],
    });
  });

  it('is set, changed and removed', () => {
    const { onVoiceChannelStatus } = useGatewayStore.getState();
    onVoiceChannelStatus(SERVER, '10', 'Ranked, no molestar');
    expect(channel('10')?.voiceStatus).toBe('Ranked, no molestar');
    onVoiceChannelStatus(SERVER, '10', 'Viendo la final');
    expect(channel('10')?.voiceStatus).toBe('Viendo la final');
    onVoiceChannelStatus(SERVER, '10', null);
    expect(channel('10')).not.toHaveProperty('voiceStatus');
    expect(channel('10')?.name).toBe('Charla');
  });

  it('the same again, or from a channel that is not visible, changes nothing', () => {
    const { onVoiceChannelStatus } = useGatewayStore.getState();
    onVoiceChannelStatus(SERVER, '10', 'Uno');
    const before = useGatewayStore.getState().servers;
    onVoiceChannelStatus(SERVER, '10', 'Uno');
    onVoiceChannelStatus(SERVER, '99', 'Otro');
    onVoiceChannelStatus('999', '10', 'Otro');
    expect(useGatewayStore.getState().servers).toBe(before);
  });

  it('the rest of channels and servers stay as they were (same objects)', () => {
    const general = channel('11');
    useGatewayStore.getState().onVoiceChannelStatus(SERVER, '10', 'Uno');
    expect(channel('11')).toBe(general);
  });
});

/**
 * The order of a server's voice states is the order people joined in: a call's tiles follow
 * it. Muting yourself or turning on the camera replaces your state but keeps your place;
 * before, the replaced state went last and the tiles changed places at every click.
 */
describe('voice states keep the joining order', () => {
  const state = (userId: string, channelId: string, patch: Partial<VoiceState> = {}) =>
    ({
      guildId: SERVER,
      channelId,
      userId,
      sessionId: `s${userId}`,
      selfMute: false,
      selfDeaf: false,
      selfVideo: false,
      selfStream: false,
      mute: false,
      deaf: false,
      user: { id: userId, username: `p${userId}`, displayName: `P${userId}` },
      channelSince: new Date(0).toISOString(),
      ...patch,
    }) as VoiceState;
  const order = () => Object.keys(useGatewayStore.getState().voiceStates[SERVER] ?? {});

  beforeEach(() => {
    useGatewayStore.setState({ voiceStates: {} });
    const { onVoiceState } = useGatewayStore.getState();
    for (const id of ['300000000000000001', '300000000000000002', '300000000000000003']) {
      onVoiceState(state(id, '10'));
    }
  });

  it('a change in the same channel keeps the place', () => {
    const { onVoiceState } = useGatewayStore.getState();
    onVoiceState(state('300000000000000001', '10', { selfMute: true }));
    onVoiceState(state('300000000000000002', '10', { selfVideo: true, selfDeaf: true }));
    expect(order()).toEqual(['300000000000000001', '300000000000000002', '300000000000000003']);
    expect(useGatewayStore.getState().voiceStates[SERVER]?.['300000000000000001']?.selfMute).toBe(
      true,
    );
  });

  it('leaving and joining again, or moving to another channel, goes last', () => {
    const { onVoiceState } = useGatewayStore.getState();
    onVoiceState({
      guildId: SERVER,
      channelId: null,
      userId: '300000000000000001',
      sessionId: 's1',
    });
    expect(order()).toEqual(['300000000000000002', '300000000000000003']);
    onVoiceState(state('300000000000000001', '10'));
    onVoiceState(state('300000000000000002', '11'));
    expect(order()).toEqual(['300000000000000003', '300000000000000001', '300000000000000002']);
  });
});

/**
 * Nicknames (docs/02, nicknames): they arrive with the usual `GUILD_MEMBER_UPDATE`. Only that
 * person's member in that server changes; the rest of the state stays as it was (with the same
 * reference), so that nothing that doesn't paint it repaints.
 */
describe('nicknames', () => {
  const OTHER = '200';
  const withNickname = (id: string, nickname: string | null, guildId = SERVER): GuildMember => ({
    ...member(id),
    guildId,
    nickname,
  });

  beforeEach(() => {
    useGatewayStore.setState({
      user: { id: ME } as unknown as PublicUser,
      servers: [
        { id: SERVER, memberCount: 3, me: { roleIds: [], nickname: null } } as unknown as Server,
        { id: OTHER, memberCount: 2, me: { roleIds: [], nickname: 'Fuera' } } as unknown as Server,
      ],
      members: {
        [SERVER]: { '2': withNickname('2', null), '3': withNickname('3', null) },
        [OTHER]: { '2': withNickname('2', null, OTHER) },
      },
    });
  });

  it('a new nickname changes only that person’s member in that server', () => {
    const before = useGatewayStore.getState();
    before.onMemberUpsert(withNickname('2', 'Dos'), false);
    const after = useGatewayStore.getState();

    expect(after.members[SERVER]?.['2']?.nickname).toBe('Dos');
    // In the other server they still have no nickname: the nickname belongs to a server.
    expect(after.members[OTHER]?.['2']?.nickname).toBeNull();
    expect(after.members[OTHER]).toBe(before.members[OTHER]);
    expect(after.members[SERVER]?.['3']).toBe(before.members[SERVER]?.['3']);
    // Neither the rail nor the server list: it isn't a join.
    expect(after.servers).toBe(before.servers);
  });

  it('removing it leaves the member with null', () => {
    useGatewayStore.getState().onMemberUpsert(withNickname('2', 'Dos'), false);
    useGatewayStore.getState().onMemberUpsert(withNickname('2', null), false);
    expect(useGatewayStore.getState().members[SERVER]?.['2']?.nickname).toBeNull();
  });

  it('mine also goes to that server’s view, and the same again does not repaint', () => {
    useGatewayStore.getState().onOwnNickname(SERVER, 'Yo aquí');
    const { servers } = useGatewayStore.getState();
    expect(servers.find((s) => s.id === SERVER)?.me.nickname).toBe('Yo aquí');
    expect(servers.find((s) => s.id === OTHER)?.me.nickname).toBe('Fuera');

    useGatewayStore.getState().onOwnNickname(SERVER, 'Yo aquí');
    expect(useGatewayStore.getState().servers).toBe(servers);
    // From a server that isn't here, nothing.
    useGatewayStore.getState().onOwnNickname('999', 'Nada');
    expect(useGatewayStore.getState().servers).toBe(servers);
  });
});

/**
 * Custom statuses (Klang 0.0.28, P1): someone else's travels in their presence paths (U5), with
 * the game's rule; yours is yours, from your user and your own presences, even while invisible;
 * and one that expires hides at its time with no event, by the store's one clock.
 */
describe('custom statuses', () => {
  const holiday = { text: 'On holiday', emoji: { name: '🏖️' }, expiresAt: null };
  const statusOf = (userId: string) => customStatusOf(useGatewayStore.getState(), userId);

  beforeEach(() => {
    useGatewayStore.setState({
      user: { id: ME, status: 'online' } as unknown as PublicUser,
      presences: {},
      activities: {},
      presencePaths: {},
      ownCustomStatus: null,
      customStatusNow: Date.now(),
      members: {},
      membersCursor: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('someone else’s arrives with the presence and goes with offline', () => {
    const { onPresence } = useGatewayStore.getState();
    onPresence('2', 'online', null, [], holiday);
    expect(statusOf('2')).toEqual(holiday);
    onPresence('2', 'offline', null, [], holiday);
    expect(statusOf('2')).toBeNull();
  });

  it('yours: from your user and your own presences; what others see of you does not touch it', () => {
    useGatewayStore.getState().onUserUpdate({ ...user(ME), customStatus: holiday });
    expect(statusOf(ME)).toEqual(holiday);
    // What the servers say of you while you're invisible.
    useGatewayStore.getState().onPresence(ME, 'offline', null, ['9'], null);
    expect(statusOf(ME)).toEqual(holiday);
    // Your own channel, invisible: still yours.
    useGatewayStore.getState().onPresence(ME, 'invisible', null, [], holiday);
    expect(statusOf(ME)).toEqual(holiday);
    useGatewayStore.getState().onPresence(ME, 'online', null, [], null);
    expect(statusOf(ME)).toBeNull();
    // A USER_UPDATE from an API before 0.0.28 doesn't carry it: it isn't touched.
    useGatewayStore.getState().onUserUpdate({ ...user(ME), customStatus: holiday });
    useGatewayStore.getState().onUserUpdate(user(ME));
    expect(statusOf(ME)).toEqual(holiday);
  });

  it('the READY brings everyone’s and yours', () => {
    useGatewayStore.getState().onReady({
      user: { id: ME, status: 'online', customStatus: { ...holiday, text: 'Mine' } },
      settings: {},
      relationships: [{ type: 'friend', user: user('2'), createdAt: new Date(0).toISOString() }],
      privateChannels: [],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
      activities: [],
      customStatuses: [{ userId: '2', ...holiday }],
    } as unknown as Parameters<ReturnType<typeof useGatewayStore.getState>['onReady']>[0]);
    expect(statusOf('2')).toEqual(holiday);
    expect(statusOf(ME)).toEqual({ ...holiday, text: 'Mine' });
  });

  it('one that expires hides by itself, with no event, and the others stay', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
    useGatewayStore.setState({ customStatusNow: Date.now() });
    const soon = { text: 'Back soon', emoji: null, expiresAt: '2026-11-27T12:30:00.000Z' };
    useGatewayStore.getState().onPresence('2', 'online', null, [], soon);
    useGatewayStore.getState().onPresence('3', 'online', null, [], holiday);
    useGatewayStore.getState().onUserUpdate({
      ...user(ME),
      customStatus: { ...soon, expiresAt: '2026-11-27T13:00:00.000Z' },
    });
    expect(statusOf('2')).toEqual(soon);
    vi.advanceTimersByTime(30 * 60_000 + 100);
    expect(statusOf('2')).toBeNull();
    expect(statusOf('3')).toEqual(holiday);
    expect(statusOf(ME)).not.toBeNull();
    vi.advanceTimersByTime(30 * 60_000 + 100);
    expect(statusOf(ME)).toBeNull();
  });
});

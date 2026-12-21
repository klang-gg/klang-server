import {
  isMuted,
  mentionsMe,
  visibleMentions,
  pendingAttention,
  unreadPrivateChannels,
  serverHasUnread,
  useGatewayStore,
  type PrivateChannel,
} from '@klang/client/gateway-store';
import type { ReadyPayload } from '@klang/protocol';
import type { NotificationPreferences, Server } from '@klang/shared';
import { readNotificationPreferences } from '@klang/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { alertForMessage, type NotificationContext } from './message-alerts.js';

/**
 * Muting on the client (docs/03, muting): what sounds and what counts as unread with a
 * muted server, channel or conversation, and that the mute expires by itself at its time.
 */
const SERVER = '100';
const GENERAL = '50';
const NOISY = '51';
const ME = '1';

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

const server = {
  id: SERVER,
  channels: [
    { id: GENERAL, type: 'text' },
    { id: NOISY, type: 'text' },
  ],
  me: { roleIds: ['rol'] },
} as unknown as Server;

const state = () => useGatewayStore.getState();

beforeEach(() => {
  useGatewayStore.setState({
    servers: [server],
    privateChannels: [privateChannel('1', '10'), privateChannel('2', '20')],
    lastMessages: { [GENERAL]: '30', [NOISY]: '40' },
    readStates: {
      [GENERAL]: { lastReadMessageId: '30', mentionCount: 0 },
      [NOISY]: { lastReadMessageId: '35', mentionCount: 1 },
      '1': { lastReadMessageId: '5', mentionCount: 2 },
      '2': { lastReadMessageId: '15', mentionCount: 1 },
    },
    mutedGuilds: {},
    mutedChannels: {},
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('what arrives with READY', () => {
  it('sets what is muted, endless as Infinity, and leaves out what expired', () => {
    const now = Date.now();
    state().onReady({
      user: { id: ME },
      settings: {},
      relationships: [],
      privateChannels: [],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
      mutes: [
        { scope: 'guild', id: SERVER, until: new Date(now + 60_000).toISOString() },
        { scope: 'guild', id: 'g1', until: new Date(now - 1).toISOString() },
        { scope: 'channel', id: NOISY, until: null },
      ],
    } as unknown as ReadyPayload);
    expect(Object.keys(state().mutedGuilds)).toEqual([SERVER]);
    expect(state().mutedChannels).toEqual({ [NOISY]: Number.POSITIVE_INFINITY });
  });

  it('an older gateway, without mutes: nothing muted', () => {
    state().onMute('guild', SERVER, Date.now() + 60_000);
    state().onReady({
      user: { id: ME },
      settings: {},
      relationships: [],
      privateChannels: [],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
    } as unknown as ReadyPayload);
    expect(state().mutedGuilds).toEqual({});
  });
});

describe('what counts as unread', () => {
  it('a muted server does not show as unread; its mentions still count', () => {
    expect(serverHasUnread(state(), SERVER)).toBe(true);
    state().onMute('guild', SERVER, Number.POSITIVE_INFINITY);
    expect(serverHasUnread(state(), SERVER)).toBe(false);
    expect(visibleMentions(state())).toBe(4);
  });

  it('a muted channel does not make its server show as unread', () => {
    state().onMute('channel', NOISY, Number.POSITIVE_INFINITY);
    expect(serverHasUnread(state(), SERVER)).toBe(false);
    // Another channel with something new does.
    useGatewayStore.setState({ lastMessages: { [GENERAL]: '31', [NOISY]: '40' } });
    expect(serverHasUnread(state(), SERVER)).toBe(true);
  });

  it('a muted conversation does not show in the rail nor add to the title', () => {
    expect(pendingAttention(state())).toBe(4);
    state().onMute('guild', 'g1', Number.POSITIVE_INFINITY);
    const { privateChannels, readStates, mutedGuilds: guildsSilenciados } = state();
    expect(
      unreadPrivateChannels(privateChannels, readStates, null, 5, guildsSilenciados).map(
        (p) => p.channelId,
      ),
    ).toEqual(['2']);
    expect(pendingAttention(state())).toBe(2);
    // Not even if it has no number (a system message).
    useGatewayStore.setState({
      readStates: { ...readStates, '1': { lastReadMessageId: '5', mentionCount: 0 } },
    });
    expect(pendingAttention(state())).toBe(2);
  });

  it('removing the mute puts everything back as it was', () => {
    state().onMute('guild', 'g1', Number.POSITIVE_INFINITY);
    state().onMute('guild', 'g1', null);
    expect(pendingAttention(state())).toBe(4);
  });
});

describe('expires by itself', () => {
  it('after its time, it stops counting and leaves the store without anyone notifying', () => {
    vi.useFakeTimers();
    const now = Date.now();
    state().onMute('guild', SERVER, now + 15 * 60_000);
    expect(serverHasUnread(state(), SERVER)).toBe(false);
    // Comparing with the time it no longer counts, before the timer fires.
    expect(serverHasUnread(state(), SERVER, now + 15 * 60_000)).toBe(true);
    vi.advanceTimersByTime(15 * 60_000);
    expect(state().mutedGuilds).toEqual({});
    expect(serverHasUnread(state(), SERVER)).toBe(true);
  });

  it('a time already past is not set', () => {
    state().onMute('channel', NOISY, Date.now() - 1);
    expect(state().mutedChannels).toEqual({});
  });
});

describe('what adds up live', () => {
  const message = (changes: Partial<Parameters<typeof mentionsMe>[0]>) => ({
    mentionUserIds: [],
    mentionRoleIds: [],
    mentionsEveryone: false,
    ...changes,
  });

  it('when muted, @everyone does not add up; your name and your roles do', () => {
    expect(mentionsMe(message({ mentionsEveryone: true }), ME, ['rol'])).toBe(true);
    expect(mentionsMe(message({ mentionsEveryone: true }), ME, ['rol'], true)).toBe(false);
    expect(mentionsMe(message({ mentionUserIds: [ME] }), ME, ['rol'], true)).toBe(true);
    expect(mentionsMe(message({ mentionRoleIds: ['rol'] }), ME, ['rol'], true)).toBe(true);
  });

  it('a message arrives muted if its server or its channel is', () => {
    expect(isMuted(state(), SERVER, GENERAL)).toBe(false);
    state().onMute('channel', NOISY, Number.POSITIVE_INFINITY);
    expect(isMuted(state(), SERVER, NOISY)).toBe(true);
    expect(isMuted(state(), SERVER, GENERAL)).toBe(false);
    state().onMute('guild', SERVER, Number.POSITIVE_INFINITY);
    expect(isMuted(state(), SERVER, GENERAL)).toBe(true);
  });
});

describe('what sounds and what notifies', () => {
  const preferences: NotificationPreferences = readNotificationPreferences({});
  const inBackground: NotificationContext = {
    preferences,
    doNotDisturb: false,
    deafened: false,
    soundsHidden: false,
    windowFocused: false,
    openChannelId: null,
    isTabLeader: true,
    canNotify: true,
  };
  const arrives = (reason: Parameters<typeof alertForMessage>[0]['reason']) =>
    alertForMessage({ channelId: GENERAL, type: 'default', mine: false, reason }, inBackground);
  /** The expected answer, typed so that renaming its fields reaches these literals too. */
  const outcome = (expected: ReturnType<typeof alertForMessage>) => expected;

  it('a muted DM: neither sounds nor notifies, unless it mentions you', () => {
    expect(arrives({ type: 'directMessage', fromFriend: true, muted: true })).toEqual(
      outcome({ playSound: false, notify: false, missed: false }),
    );
    expect(
      arrives({ type: 'directMessage', fromFriend: true, muted: true, directMention: true }),
    ).toEqual(outcome({ playSound: true, notify: true, missed: false }));
  });

  it('a muted server: @everyone is silent, your name sounds', () => {
    const everyone = {
      type: 'server' as const,
      directMention: false,
      generalMention: true,
      muted: true,
    };
    expect(arrives(everyone).playSound).toBe(false);
    expect(arrives(everyone).notify).toBe(false);
    expect(arrives({ ...everyone, directMention: true }).playSound).toBe(true);
    expect(arrives({ ...everyone, roleMention: true }).notify).toBe(true);
  });
});

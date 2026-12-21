import {
  isMuted,
  notificationLevelOf,
  serverHasUnread,
  useGatewayStore,
} from '@klang/client/gateway-store';
import type { ReadyPayload } from '@klang/protocol';
import { levelForMessage, readNotificationPreferences, type Server } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { alertForMessage, type NotificationContext } from './message-alerts.js';
import { switcherItems } from './quick-switcher.js';

/**
 * The notification level of each server and muting a category, on the client (docs/03,
 * notification level and muting; Klang 0.0.24): the reducer (`READY`, your change, another
 * session's), what sounds and notifies with each level, and that a muted category covers its
 * channels and their threads.
 */
const put = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
// The request is @klang/client's (shared with the phone), which imports its own api module.
vi.mock('@klang/client/api', () => ({
  ApiRequestError: class extends Error {},
  api: {
    put: (path: string, body: unknown) => put(path, body),
  },
}));
const notify = vi.fn<(text: string, options: unknown) => void>();
vi.mock('@klang/ui', () => ({
  showToast: (text: string, options: unknown) => {
    notify(text, options);
  },
}));

const { setNotificationLevel, receiveNotificationLevelUpdate } =
  await import('./notification-levels.js');

const SERVER = '100';
const OTHER = '200';
const CATEGORY = '40';
const INSIDE = '41';
const LOOSE = '50';
const THREAD = '60';
const ME = '1';

const server = {
  id: SERVER,
  name: 'Klang',
  iconUrl: null,
  channels: [
    { id: CATEGORY, type: 'category', name: 'Voice', parentId: null },
    { id: INSIDE, type: 'text', name: 'inside', parentId: CATEGORY },
    { id: LOOSE, type: 'text', name: 'loose', parentId: null },
  ],
  me: { roleIds: [] },
} as unknown as Server;

const state = () => useGatewayStore.getState();

function pending<T>() {
  let resolve!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((ok, ko) => {
    resolve = ok;
    fail = ko;
  });
  return { promise, resolve, fail };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function ready(extra: Record<string, unknown>): ReadyPayload {
  return {
    user: { id: ME },
    settings: {},
    relationships: [],
    privateChannels: [],
    readStates: [],
    guilds: [],
    voiceStates: [],
    calls: [],
    mutes: [],
    ...extra,
  } as unknown as ReadyPayload;
}

beforeEach(() => {
  put.mockReset();
  notify.mockReset();
  useGatewayStore.setState({
    servers: [server],
    privateChannels: [],
    lastMessages: { [INSIDE]: '30', [LOOSE]: '20' },
    readStates: {
      [INSIDE]: { lastReadMessageId: '10', mentionCount: 2 },
      [LOOSE]: { lastReadMessageId: '20', mentionCount: 0 },
    },
    threads: {},
    followedThreads: {},
    mutedGuilds: {},
    mutedChannels: {},
    notificationLevels: {},
  });
});

describe('the notification level in the store', () => {
  it('READY brings the levels; "only mentions" is not stored', () => {
    state().onReady(
      ready({
        notificationLevels: [
          { guildId: SERVER, level: 'all' },
          { guildId: OTHER, level: 'mentions' },
        ],
      }),
    );
    expect(state().notificationLevels).toEqual({ [SERVER]: 'all' });
    expect(notificationLevelOf(state(), SERVER)).toBe('all');
    expect(notificationLevelOf(state(), OTHER)).toBe('mentions');
  });

  it('a 0.0.23 gateway, without levels: every server, "only mentions"', () => {
    state().onNotificationLevel(SERVER, 'nothing');
    state().onReady(ready({}));
    expect(state().notificationLevels).toEqual({});
  });

  it('choosing paints at once, and "only mentions" removes it', async () => {
    put.mockResolvedValue({ guildId: SERVER, level: 'nothing' });
    setNotificationLevel(SERVER, 'nothing');
    expect(notificationLevelOf(state(), SERVER)).toBe('nothing');
    expect(put).toHaveBeenCalledWith(`/api/v1/users/@me/guilds/${SERVER}/notification-level`, {
      level: 'nothing',
    });
    await flush();
    put.mockResolvedValue({ guildId: SERVER, level: 'mentions' });
    setNotificationLevel(SERVER, 'mentions');
    await flush();
    expect(state().notificationLevels).toEqual({});
  });

  it('if the API says no, it goes back and says so', async () => {
    const answer = pending<unknown>();
    put.mockReturnValue(answer.promise);
    setNotificationLevel(SERVER, 'all');
    expect(notificationLevelOf(state(), SERVER)).toBe('all');
    answer.fail(new Error('down'));
    await flush();
    expect(notificationLevelOf(state(), SERVER)).toBe('mentions');
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('its own echo does not overwrite it; another session’s change applies', async () => {
    const answer = pending<unknown>();
    put.mockReturnValue(answer.promise);
    setNotificationLevel(SERVER, 'all');
    receiveNotificationLevelUpdate({ guildId: SERVER, level: 'mentions' });
    expect(notificationLevelOf(state(), SERVER)).toBe('all');
    answer.resolve({ guildId: SERVER, level: 'all' });
    await flush();
    receiveNotificationLevelUpdate({ guildId: SERVER, level: 'nothing' });
    expect(notificationLevelOf(state(), SERVER)).toBe('nothing');
  });
});

describe('what sounds and notifies with each level', () => {
  const context: NotificationContext = {
    preferences: readNotificationPreferences({}),
    doNotDisturb: false,
    deafened: false,
    soundsHidden: false,
    windowFocused: false,
    openChannelId: null,
    isTabLeader: true,
    canNotify: true,
  };
  const arrives = (
    level: 'all' | 'mentions' | 'nothing',
    mention: { directMention: boolean; generalMention: boolean },
    muted = false,
    type: 'default' | 'member_join' = 'default',
  ) =>
    alertForMessage(
      {
        channelId: LOOSE,
        type,
        mine: false,
        reason: { type: 'server', ...mention, muted, level: levelForMessage(level, type) },
      },
      context,
    );
  const PLAIN = { directMention: false, generalMention: false };
  const DIRECT = { directMention: true, generalMention: false };

  it('"all messages": a plain message sounds and notifies; a system notice does not', () => {
    expect(arrives('all', PLAIN)).toEqual({ playSound: true, notify: true, missed: false });
    expect(arrives('all', PLAIN, false, 'member_join').playSound).toBe(false);
    expect(arrives('mentions', PLAIN).playSound).toBe(false);
  });

  it('"all messages" inside a mute: only what is for you', () => {
    expect(arrives('all', PLAIN, true).playSound).toBe(false);
    expect(arrives('all', DIRECT, true).playSound).toBe(true);
  });

  it('"nothing": not even a mention by name', () => {
    expect(arrives('nothing', DIRECT)).toEqual({ playSound: false, notify: false, missed: false });
    expect(arrives('mentions', DIRECT).playSound).toBe(true);
  });
});

describe('a muted category', () => {
  it('covers its channels, not the loose ones', () => {
    expect(isMuted(state(), SERVER, INSIDE)).toBe(false);
    state().onMute('channel', CATEGORY, Number.POSITIVE_INFINITY);
    expect(isMuted(state(), SERVER, INSIDE)).toBe(true);
    expect(isMuted(state(), SERVER, LOOSE)).toBe(false);
  });

  it('and the threads of its channels, like a muted channel does', () => {
    useGatewayStore.setState({
      threads: { [THREAD]: { id: THREAD, parentId: INSIDE } as never },
    });
    expect(isMuted(state(), SERVER, THREAD)).toBe(false);
    state().onMute('channel', INSIDE, Number.POSITIVE_INFINITY);
    expect(isMuted(state(), SERVER, THREAD)).toBe(true);
    state().onMute('channel', INSIDE, null);
    state().onMute('channel', CATEGORY, Number.POSITIVE_INFINITY);
    expect(isMuted(state(), SERVER, THREAD)).toBe(true);
  });

  it('its channels do not make the server show as unread; their mentions still count', () => {
    expect(serverHasUnread(state(), SERVER)).toBe(true);
    state().onMute('channel', CATEGORY, Number.POSITIVE_INFINITY);
    expect(serverHasUnread(state(), SERVER)).toBe(false);
    const items = switcherItems({ ...state(), relationships: [] }, Date.now());
    const inside = items.find((item) => item.key === `channel:${INSIDE}`);
    expect(inside).toMatchObject({ muted: true, unread: false, mentions: 2 });
  });
});

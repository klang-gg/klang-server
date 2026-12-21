import {
  pinnedCount,
  pinnedFromReady,
  useGatewayStore,
  type PrivateChannel,
} from '@klang/client/gateway-store';
import { orderWithPinned, type DmListOrder } from '@klang/client/sidebar-order';
import type { ReadyPayload } from '@klang/protocol';
import { PINNED_CONVERSATIONS_LIMIT } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pinning conversations on the client (docs/03, pinned conversations): the reducer (what
 * arrives from the `READY`, from another session and when closing or leaving), the list order
 * with its two sections, and that pinning is painted at once, is undone if the API says no,
 * isn't overwritten by its own echo and doesn't offer the eleventh.
 */
const put = vi.fn<(path: string) => Promise<unknown>>();
const del = vi.fn<(path: string) => Promise<null>>();
// The request is @klang/client's (shared with the phone), which imports its own api module.
vi.mock('@klang/client/api', () => ({
  ApiRequestError: class extends Error {},
  api: {
    put: (path: string) => put(path),
    delete: (path: string) => del(path),
  },
}));
const notify = vi.fn<(text: string, options: unknown) => void>();
vi.mock('@klang/ui', () => ({
  showToast: (text: string, options: unknown) => {
    notify(text, options);
  },
}));

const { unpinConversation, pinConversation, receiveConversationPin } =
  await import('./pinned-conversations.js');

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

const state = () => useGatewayStore.getState();
const pinned = () => state().pinnedConversations;
const order = () => orderWithPinned(state().privateChannels, pinned());
/** A list order, typed so that renaming its fields follows here too. */
const listOrder = (expected: DmListOrder) => expected;

/** An API response that arrives (or fails) when the test says so. */
function pending<T>() {
  let resolve!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((ok, ko) => {
    resolve = ok;
    fail = ko;
  });
  return { promise, resolve, fail };
}

/** Lets the already-resolved promises run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  put.mockReset();
  del.mockReset();
  notify.mockReset();
  useGatewayStore.setState({
    privateChannels: [
      privateChannel('1', '10'),
      privateChannel('2', '20'),
      privateChannel('3', '30'),
    ],
    pinnedConversations: {},
  });
});

describe('the reducer', () => {
  it('the READY sets the pinned ones and replaces the previous ones', () => {
    useGatewayStore.setState({ pinnedConversations: { g3: 1 } });
    state().onReady({
      user: { id: '9' },
      settings: {},
      relationships: [],
      privateChannels: [privateChannel('1', '10'), privateChannel('2', '20')],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
      mutes: [],
      pinnedConversations: [
        { guildId: 'g1', pinnedAt: '2026-10-19T10:00:00.000Z' },
        { guildId: 'g2', pinnedAt: '2026-10-19T09:00:00.000Z' },
      ],
    } as unknown as ReadyPayload);
    expect(pinned()).toEqual({
      g1: Date.parse('2026-10-19T10:00:00.000Z'),
      g2: Date.parse('2026-10-19T09:00:00.000Z'),
    });
  });

  it('a READY from an older gateway (without pinnedConversations) pins nothing', () => {
    useGatewayStore.setState({ pinnedConversations: { g3: 1 } });
    state().onReady({
      user: { id: '9' },
      settings: {},
      relationships: [],
      privateChannels: [],
      readStates: [],
      guilds: [],
      voiceStates: [],
      calls: [],
    } as unknown as ReadyPayload);
    expect(pinned()).toEqual({});
  });

  it('a date that cannot be understood does not get in', () => {
    expect(pinnedFromReady([{ guildId: 'g1', pinnedAt: 'ayer' }])).toEqual({});
  });

  it('pin and unpin; the same again does not change the state', () => {
    state().onConversationPin('g2', 5);
    expect(pinned()).toEqual({ g2: 5 });
    const before = pinned();
    state().onConversationPin('g2', 5);
    expect(pinned()).toBe(before);
    state().onConversationPin('g2', null);
    expect(pinned()).toEqual({});
    const without = pinned();
    state().onConversationPin('g2', null);
    expect(pinned()).toBe(without);
  });

  it('closing or leaving a pinned one unpins it; if it comes back, it comes back unpinned', () => {
    state().onConversationPin('g2', 5);
    state().onConversationPin('g3', 6);
    state().onChannelDelete('2');
    expect(state().privateChannels.map((c) => c.channelId)).toEqual(['1', '3']);
    expect(pinned()).toEqual({ g3: 6 });

    state().onChannelCreate(privateChannel('2', '40'));
    expect(order()).toEqual(listOrder({ pinned: ['3'], rest: ['2', '1'] }));
  });

  it('closing an unpinned one does not touch the pinned ones', () => {
    state().onConversationPin('g3', 6);
    const before = pinned();
    state().onChannelDelete('1');
    expect(pinned()).toBe(before);
  });

  it('pinning one moves the order, not the conversations (the rows do not repaint)', () => {
    const conversations = state().privateChannels;
    state().onConversationPin('g1', 5);
    expect(state().privateChannels).toBe(conversations);
    expect(order()).toEqual(listOrder({ pinned: ['1'], rest: ['3', '2'] }));
  });

  it('a message in a pinned one does not move it out of its section', () => {
    state().onConversationPin('g1', 5);
    state().onConversationPin('g2', 6);
    state().onMessage('1', '99', false);
    expect(order()).toEqual(listOrder({ pinned: ['2', '1'], rest: ['3'] }));
  });

  it('counts only the pinned ones that are in the list', () => {
    useGatewayStore.setState({ pinnedConversations: { g1: 1, g2: 2, other: 3 } });
    expect(pinnedCount(state())).toBe(2);
  });
});

describe('pinning from the menu', () => {
  it('it is painted at once and keeps the API date', async () => {
    const response = pending<unknown>();
    put.mockReturnValue(response.promise);
    pinConversation('g1');
    expect(put).toHaveBeenCalledWith('/api/v1/users/@me/guilds/g1/pin');
    expect(order().pinned).toEqual(['1']);

    response.resolve({ guildId: 'g1', pinnedAt: '2026-10-19T10:00:00.000Z' });
    await flush();
    expect(pinned()).toEqual({ g1: Date.parse('2026-10-19T10:00:00.000Z') });
  });

  it('if the API says no, it goes back to how it was and says so', async () => {
    put.mockRejectedValue(new Error('no network'));
    pinConversation('g1');
    expect(pinned()).toHaveProperty('g1');
    await flush();
    expect(pinned()).toEqual({});
    expect(notify).toHaveBeenCalledWith(expect.any(String), { kind: 'error' });
  });

  it('its own echo does not overwrite a change that comes after', async () => {
    const pinRequest = pending<unknown>();
    put.mockReturnValue(pinRequest.promise);
    const unpinRequest = pending<null>();
    del.mockReturnValue(unpinRequest.promise);

    pinConversation('g1');
    unpinConversation('g1');
    expect(pinned()).toEqual({});
    // The echo of the first arrives while the second is in flight: it's ignored.
    receiveConversationPin({ guildId: 'g1', pinnedAt: '2026-10-19T10:00:00.000Z' });
    expect(pinned()).toEqual({});

    pinRequest.resolve({ guildId: 'g1', pinnedAt: '2026-10-19T10:00:00.000Z' });
    await flush();
    expect(pinned()).toEqual({});
    unpinRequest.resolve(null);
    await flush();
    expect(pinned()).toEqual({});
  });

  it('what comes from another session is applied', () => {
    receiveConversationPin({ guildId: 'g2', pinnedAt: '2026-10-19T10:00:00.000Z' });
    expect(order().pinned).toEqual(['2']);
    receiveConversationPin({ guildId: 'g2', pinnedAt: null });
    expect(order().pinned).toEqual([]);
  });

  it('with the cap reached it does not try: it says so without the row going up and down', () => {
    const many = Array.from({ length: PINNED_CONVERSATIONS_LIMIT + 1 }, (_, i) =>
      privateChannel(String(i + 1), String(100 + i)),
    );
    useGatewayStore.setState({
      privateChannels: many,
      pinnedConversations: Object.fromEntries(
        many.slice(0, PINNED_CONVERSATIONS_LIMIT).map((c, i) => [c.guildId, i + 1]),
      ),
    });
    const before = pinned();
    pinConversation(`g${String(PINNED_CONVERSATIONS_LIMIT + 1)}`);
    expect(put).not.toHaveBeenCalled();
    expect(pinned()).toBe(before);
    expect(notify).toHaveBeenCalledWith(expect.any(String), { kind: 'error' });
  });

  it('pinning one that already is does nothing', () => {
    useGatewayStore.setState({ pinnedConversations: { g1: 1 } });
    pinConversation('g1');
    expect(put).not.toHaveBeenCalled();
  });
});

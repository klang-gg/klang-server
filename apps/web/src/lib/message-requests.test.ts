import {
  callsOutsideRequests,
  inRequests,
  messageRequestsOf,
  pendingAttention,
  unreadPrivateChannels,
  useGatewayStore,
  visibleMentions,
  type PrivateChannel,
} from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

/**
 * Message requests in the client (Klang 0.0.28, R2; docs/03, "Solicitudes de mensaje"): a DM in
 * your requests is out of the list, the rail and every counter, and only shows in Requests once
 * it has a message. Accepting (a `CHANNEL_UPDATE` with `requestSince: null`) brings it back.
 */
function dm(channelId: string, lastMessageId: string | null, requestSince?: string | null) {
  return {
    guildId: `g${channelId}`,
    channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    recipients: [],
    lastMessageId,
    ...(requestSince === undefined ? {} : { requestSince }),
  } satisfies PrivateChannel;
}

const SINCE = '2026-11-27T10:00:00.000Z';

describe('which conversations are requests', () => {
  it('only a DM with `requestSince`', () => {
    expect(inRequests(dm('1', '10', SINCE))).toBe(true);
    expect(inRequests(dm('1', '10', null))).toBe(false);
    expect(inRequests(dm('1', '10'))).toBe(false);
    expect(inRequests({ ...dm('1', '10', SINCE), type: 'group' })).toBe(false);
    expect(inRequests(null)).toBe(false);
  });

  it('Requests shows the ones with a message, the most recent first; an empty one, nowhere', () => {
    const channels = [
      dm('1', '9', SINCE),
      dm('2', null, SINCE),
      dm('3', '100', SINCE),
      dm('4', '50'),
    ];
    expect(messageRequestsOf(channels)).toEqual(['3', '1']);
  });
});

describe('a request does not call for you', () => {
  const channels = [dm('1', '20', SINCE), dm('2', '30')];
  const readStates = {
    '1': { lastReadMessageId: null, mentionCount: 4 },
    '2': { lastReadMessageId: null, mentionCount: 1 },
  };

  it('not on the rail', () => {
    expect(unreadPrivateChannels(channels, readStates).map((c) => c.channelId)).toEqual(['2']);
  });

  it('not in the tab title or the taskbar', () => {
    const state = { privateChannels: channels, readStates, servers: [] as Server[] };
    expect(visibleMentions(state)).toBe(1);
    expect(pendingAttention(state)).toBe(1);
  });
});

describe('the store', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      privateChannels: [dm('1', '20', SINCE)],
      readStates: {},
      servers: [{ id: '100', me: { roleIds: [], nickname: null } } as unknown as Server],
    });
  });

  const channel = () => useGatewayStore.getState().privateChannels[0];

  it('accepting (CHANNEL_UPDATE with null) takes it out of Requests', () => {
    useGatewayStore.getState().onChannelUpdate({ ...dm('1', null), requestSince: null });
    expect(channel()?.requestSince).toBeNull();
    // The update doesn't bring the last message: it keeps it.
    expect(channel()?.lastMessageId).toBe('20');
  });

  it('a CHANNEL_CREATE of one already there only changes whether it is a request', () => {
    const before = useGatewayStore.getState().privateChannels;
    useGatewayStore.getState().onChannelCreate(dm('1', null, SINCE));
    expect(useGatewayStore.getState().privateChannels).toBe(before);
    useGatewayStore.getState().onChannelCreate(dm('1', null));
    expect(channel()?.requestSince).toBeNull();
    expect(channel()?.lastMessageId).toBe('20');
  });

  it('a message in a request does not add to its counter', () => {
    useGatewayStore.getState().onMessage('1', '21', false, false);
    expect(useGatewayStore.getState().readStates['1']?.mentionCount ?? 0).toBe(0);
    expect(channel()?.lastMessageId).toBe('21');
  });

  it('"Allow direct messages" per server: in its view, and the same repaints nothing', () => {
    const { onGuildPrivacy } = useGatewayStore.getState();
    const before = useGatewayStore.getState().servers;
    onGuildPrivacy('100', true);
    expect(useGatewayStore.getState().servers).toBe(before);
    onGuildPrivacy('100', false);
    expect(useGatewayStore.getState().servers[0]?.me.allowDms).toBe(false);
  });
});

describe('a call in a request', () => {
  it('does not ring nor show; the rest stay as they were', () => {
    const call = { channelId: '1' } as never;
    const other = { channelId: '2' } as never;
    const calls = { '1': call, '2': other };
    expect(callsOutsideRequests(calls, [dm('1', '10', SINCE), dm('2', '10')])).toEqual({
      '2': other,
    });
    // Without requests, the same object: nothing repaints.
    expect(callsOutsideRequests(calls, [dm('1', '10'), dm('2', '10')])).toBe(calls);
  });
});

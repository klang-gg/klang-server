import type { Server } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  channelHasUnread,
  readStateAfterAck,
  pendingAttention,
  hasUnread,
  useGatewayStore,
  type PrivateChannel,
} from './gateway-store.js';

/**
 * Reading in another session (`MESSAGE_ACK`, docs/03, multiple sessions):
 * what you read on the laptop turns off here the dot, the mentions and the title's number; an
 * old ack doesn't move back what's read, and the echo of what this session has already marked
 * changes nothing.
 */
const CHANNEL = '500';
const MD = '600';

const server = {
  id: '100',
  name: 'Servidor',
  channels: [{ id: CHANNEL, type: 'text', name: 'general', parentId: null }],
} as unknown as Server;

const md: PrivateChannel = {
  guildId: '601',
  channelId: MD,
  type: 'dm',
  name: null,
  iconUrl: null,
  ownerId: null,
  recipients: [],
  lastMessageId: '650',
};

const state = () => useGatewayStore.getState();

beforeEach(() => {
  useGatewayStore.setState({
    servers: [server],
    privateChannels: [md],
    lastMessages: { [CHANNEL]: '520' },
    readStates: {
      [CHANNEL]: { lastReadMessageId: '510', mentionCount: 2 },
      [MD]: { lastReadMessageId: '640', mentionCount: 3 },
    },
    mutedGuilds: {},
    mutedChannels: {},
  });
});

describe('MESSAGE_ACK from another session', () => {
  it('reading in another session turns off the dot and the mentions of a server channel', () => {
    expect(pendingAttention(state())).toBe(5);
    state().onReadAck([{ channelId: CHANNEL, messageId: '520' }]);
    expect(state().readStates[CHANNEL]).toEqual({ lastReadMessageId: '520', mentionCount: 0 });
    expect(channelHasUnread(state().lastMessages[CHANNEL], state().readStates[CHANNEL])).toBe(
      false,
    );
    // The title's and the badge's number: only the DM is left.
    expect(pendingAttention(state())).toBe(3);
  });

  it('and the same in a DM: out with the list’s and the rail’s counter', () => {
    state().onReadAck([{ channelId: MD, messageId: '650' }]);
    expect(state().readStates[MD]).toEqual({ lastReadMessageId: '650', mentionCount: 0 });
    expect(hasUnread(md, state().readStates[MD])).toBe(false);
    expect(pendingAttention(state())).toBe(2);
  });

  it('several channels at once, in a single change', () => {
    let notifications = 0;
    const unsubscribe = useGatewayStore.subscribe(() => {
      notifications += 1;
    });
    state().onReadAck([
      { channelId: CHANNEL, messageId: '520' },
      { channelId: MD, messageId: '650' },
    ]);
    unsubscribe();
    expect(notifications).toBe(1);
    expect(pendingAttention(state())).toBe(0);
  });

  it('an old ack does not move back what is read nor turns anything on', () => {
    state().onRead(CHANNEL, '520');
    const before = state().readStates;
    state().onReadAck([{ channelId: CHANNEL, messageId: '505' }]);
    expect(state().readStates).toBe(before);
    expect(state().readStates[CHANNEL]).toEqual({ lastReadMessageId: '520', mentionCount: 0 });
  });

  it('the echo of what this session has already marked changes nothing (nor notifies anyone)', () => {
    state().onRead(CHANNEL, '520');
    const before = state();
    let notifications = 0;
    const unsubscribe = useGatewayStore.subscribe(() => {
      notifications += 1;
    });
    state().onReadAck([{ channelId: CHANNEL, messageId: '520' }]);
    unsubscribe();
    expect(notifications).toBe(0);
    expect(state()).toBe(before);
  });

  it('if there is already a newer message here, the mentions stay (they may be from it)', () => {
    // The other session read up to 515; here 520 has already arrived, which mentions you.
    state().onReadAck([{ channelId: CHANNEL, messageId: '515' }]);
    expect(state().readStates[CHANNEL]).toEqual({ lastReadMessageId: '515', mentionCount: 2 });
    expect(channelHasUnread(state().lastMessages[CHANNEL], state().readStates[CHANNEL])).toBe(true);
  });

  it('a channel without a read state ends up read', () => {
    useGatewayStore.setState({ readStates: {} });
    state().onReadAck([{ channelId: CHANNEL, messageId: '520' }]);
    expect(state().readStates[CHANNEL]).toEqual({ lastReadMessageId: '520', mentionCount: 0 });
  });
});

describe('readStateAfterAck', () => {
  it('compares as numbers, not as text', () => {
    // '99' > '100' as text: with BigInt, 100 is newer.
    expect(readStateAfterAck({ lastReadMessageId: '99', mentionCount: 1 }, '100', '100')).toEqual({
      lastReadMessageId: '100',
      mentionCount: 0,
    });
    expect(
      readStateAfterAck({ lastReadMessageId: '100', mentionCount: 0 }, '100', '99'),
    ).toBeNull();
  });

  it('without a known last message, everything is seen', () => {
    expect(readStateAfterAck({ lastReadMessageId: null, mentionCount: 4 }, undefined, '7')).toEqual(
      {
        lastReadMessageId: '7',
        mentionCount: 0,
      },
    );
  });
});

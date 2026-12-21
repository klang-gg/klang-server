import { pendingAttention, type PrivateChannel, type ReadState } from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { titleWithPending } from './tab-title.js';

function withLast(channelId: string, lastMessageId: string | null): PrivateChannel {
  return {
    guildId: 'g' + channelId,
    channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    recipients: [],
    lastMessageId,
  } as unknown as PrivateChannel;
}

const read = (lastReadMessageId: string | null, mentionCount = 0): ReadState => ({
  lastReadMessageId,
  mentionCount,
});

describe('the tab title', () => {
  it('"(3) Klang" with something pending, and plain "Klang" with nothing', () => {
    expect(titleWithPending(3)).toBe('(3) Klang');
    expect(titleWithPending(1)).toBe('(1) Klang');
    expect(titleWithPending(0)).toBe('Klang');
  });

  it('counts the same as the desktop badge: mentions and unread private messages', () => {
    const state = {
      servers: [{ id: 's', channels: [{ id: '50' }, { id: '60' }] } as unknown as Server],
      privateChannels: [withLast('1', '12'), withLast('2', '20'), withLast('3', '30')],
      readStates: {
        // A DM with two unread messages: two.
        '1': read('10', 2),
        // One unread and without a number (a call notice): counts one.
        '2': read('15'),
        // One read: nothing.
        '3': read('30'),
        // A mention in a channel: one.
        '50': read('40', 1),
        // A channel with unread messages but no mention doesn't count: it doesn't ask you back.
        '60': read('40'),
      },
    };
    expect(pendingAttention(state)).toBe(4);
    expect(titleWithPending(pendingAttention(state))).toBe('(4) Klang');
  });

  it('what is not in the list (a closed DM) does not count', () => {
    expect(
      pendingAttention({
        servers: [],
        privateChannels: [],
        readStates: { '1': read('5', 3) },
      }),
    ).toBe(0);
  });
});

describe('followTabTitle', () => {
  it('changes the title when the number changes, and only then', async () => {
    const titles: string[] = [];
    const fakeDocument = {
      get title() {
        return titles.at(-1) ?? '';
      },
      set title(title: string) {
        titles.push(title);
      },
    };
    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });
    const { useGatewayStore } = await import('@klang/client/gateway-store');
    const { followTabTitle: seguirElTitulo } = await import('./tab-title.js');
    useGatewayStore.setState({
      servers: [],
      privateChannels: [withLast('1', '12')],
      readStates: {},
    });
    seguirElTitulo();
    // Without a read state, the DM is unread: one.
    expect(titles).toEqual(['(1) Klang']);
    const { onMessage, onRead, onTyping } = useGatewayStore.getState();
    // The first message already counted (the DM was unread): the number is the same, nothing.
    onMessage('1', '13', false);
    expect(titles).toEqual(['(1) Klang']);
    onMessage('1', '14', false);
    expect(titles).toEqual(['(1) Klang', '(2) Klang']);
    // What doesn't change the number doesn't touch the title.
    onTyping('1', '7');
    expect(titles).toHaveLength(2);
    onRead('1', '14');
    expect(titles).toEqual(['(1) Klang', '(2) Klang', 'Klang']);
  });
});

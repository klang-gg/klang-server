import { describe, expect, it } from 'vitest';

import {
  applyRailOrder,
  newestFirst,
  sameOrder,
  moveToGap,
  orderWithPinned,
  conversationOrder,
  holdOrder,
  holdDmListOrder,
  type DmListOrder,
} from './sidebar-order.js';

/** A list order, typed so that renaming its fields follows here too. */
const listOrder = (order: DmListOrder) => order;

describe('orderWithPinned', () => {
  // Four conversations; the most active one is 13.
  const list = [
    { guildId: 'g10', channelId: '10', lastMessageId: '50' },
    { guildId: 'g11', channelId: '11', lastMessageId: '70' },
    { guildId: 'g12', channelId: '12', lastMessageId: '60' },
    { guildId: 'g13', channelId: '13', lastMessageId: '80' },
  ];

  it('without pinned ones, everything by activity, as always', () => {
    expect(orderWithPinned(list, {})).toEqual(
      listOrder({ pinned: [], rest: ['13', '11', '12', '10'] }),
    );
  });

  it('the pinned ones on top, the last one you pinned first, even if they are quiet', () => {
    // 10 is the quietest and the last pinned: it goes at the very top.
    expect(orderWithPinned(list, { g12: 1_000, g10: 2_000 })).toEqual(
      listOrder({ pinned: ['10', '12'], rest: ['13', '11'] }),
    );
  });

  it('a new message moves the rest, not the pinned ones', () => {
    const withMessage = list.map((c) => (c.channelId === '12' ? { ...c, lastMessageId: '90' } : c));
    const withAnother = list.map((c) => (c.channelId === '11' ? { ...c, lastMessageId: '90' } : c));
    const pinned = { g10: 2_000, g12: 1_000 };
    expect(orderWithPinned(withMessage, pinned).pinned).toEqual(['10', '12']);
    expect(orderWithPinned(withAnother, pinned)).toEqual(
      listOrder({ pinned: ['10', '12'], rest: ['11', '13'] }),
    );
  });

  it('when unpinned, it goes back to its place by activity', () => {
    expect(orderWithPinned(list, { g11: 1_000 }).rest).toEqual(['13', '12', '10']);
    expect(orderWithPinned(list, {}).rest).toEqual(['13', '11', '12', '10']);
  });

  it('what is pinned for a conversation that is not in the list does not count', () => {
    expect(orderWithPinned(list, { other: 5_000, g13: 1_000 })).toEqual(
      listOrder({ pinned: ['13'], rest: ['11', '12', '10'] }),
    );
  });

  it('on a date tie, the newest channel first', () => {
    expect(orderWithPinned(list, { g10: 1_000, g12: 1_000 }).pinned).toEqual(['12', '10']);
  });
});

describe('holdDmListOrder', () => {
  it('with the pointer over it, the rest stays still and so do the pinned ones', () => {
    const held = listOrder({ pinned: ['a'], rest: ['b', 'c', 'd'] });
    expect(holdDmListOrder(held, listOrder({ pinned: ['a'], rest: ['d', 'b', 'c'] }))).toEqual(
      held,
    );
  });

  it('pinning or unpinning shows at once, even if the pointer is over it', () => {
    const held = listOrder({ pinned: ['a'], rest: ['b', 'c', 'd'] });
    const onPin = listOrder({ pinned: ['c', 'a'], rest: ['d', 'b'] });
    expect(holdDmListOrder(held, onPin)).toBe(onPin);
    const onUnpin = listOrder({ pinned: [], rest: ['b', 'a', 'c', 'd'] });
    expect(holdDmListOrder(held, onUnpin)).toBe(onUnpin);
  });
});

describe('newestFirst', () => {
  it('compares snowflakes as numbers, also of different length', () => {
    // As text, '9' > '10'; as a snowflake, no.
    expect(['9', '10', '100', '11'].sort(newestFirst)).toEqual(['100', '11', '10', '9']);
    expect(newestFirst('5', '5')).toBe(0);
  });

  it('gives the same as comparing with BigInt', () => {
    const ids = ['1335798273728217088', '1335798273728217089', '999999999999999999', '7'];
    const withBigInt = [...ids].sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1));
    expect([...ids].sort(newestFirst)).toEqual(withBigInt);
  });
});

describe('conversationOrder', () => {
  it('from the most recent last message to the oldest', () => {
    expect(
      conversationOrder([
        { channelId: '10', lastMessageId: '50' },
        { channelId: '11', lastMessageId: '70' },
        { channelId: '12', lastMessageId: '60' },
      ]),
    ).toEqual(['11', '12', '10']);
  });

  it('without messages it counts from when it was opened (the snowflake of its channel)', () => {
    expect(
      conversationOrder([
        { channelId: '10', lastMessageId: '50' },
        // Opened after the other one's last message, and nothing written: it goes on top.
        { channelId: '55', lastMessageId: null },
        // Opened long ago, nothing written: at the bottom.
        { channelId: '3' },
      ]),
    ).toEqual(['55', '10', '3']);
  });

  it('a new message, yours or not, moves it to the top', () => {
    const withLuis = { channelId: '10', lastMessageId: '50' };
    expect(conversationOrder([withLuis, { channelId: '11', lastMessageId: '40' }])).toEqual([
      '10',
      '11',
    ]);
    expect(conversationOrder([withLuis, { channelId: '11', lastMessageId: '51' }])).toEqual([
      '11',
      '10',
    ]);
  });

  it('does not touch the list it receives', () => {
    const list = [
      { channelId: '1', lastMessageId: '2' },
      { channelId: '3', lastMessageId: '4' },
    ];
    conversationOrder(list);
    expect(list.map((c) => c.channelId)).toEqual(['1', '3']);
  });
});

describe('holdOrder', () => {
  it('with the pointer over it, nothing changes place', () => {
    expect(holdOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['a', 'b', 'c']);
  });

  it('what goes, goes; what is new shows on top', () => {
    expect(holdOrder(['a', 'b', 'c'], ['d', 'c', 'a'])).toEqual(['d', 'a', 'c']);
  });
});

describe('applyRailOrder', () => {
  const s = (id: string) => ({ id });
  const servers = [s('1'), s('2'), s('3'), s('4')];

  it('puts the servers in the saved order', () => {
    expect(applyRailOrder(servers, ['3', '1', '4', '2']).map((x) => x.id)).toEqual([
      '3',
      '1',
      '4',
      '2',
    ]);
  });

  it('those not in the order (just joined) go on top, as they were', () => {
    expect(applyRailOrder(servers, ['4', '2']).map((x) => x.id)).toEqual(['1', '3', '4', '2']);
  });

  it('what is not a server of yours does not count', () => {
    expect(applyRailOrder(servers, ['9', '2', '1', '4', '3']).map((x) => x.id)).toEqual([
      '2',
      '1',
      '4',
      '3',
    ]);
  });

  it('the same order returns the same list, so as not to repaint the rail', () => {
    expect(applyRailOrder(servers, ['1', '2', '3', '4'])).toBe(servers);
  });
});

describe('moveToGap', () => {
  const ids = ['a', 'b', 'c', 'd'];

  it('at the very top, in the middle and at the end', () => {
    expect(moveToGap(ids, 'c', 0)).toEqual(['c', 'a', 'b', 'd']);
    expect(moveToGap(ids, 'a', 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveToGap(ids, 'b', 3)).toEqual(['a', 'c', 'd', 'b']);
  });

  it('null if it stays where it was', () => {
    expect(moveToGap(ids, 'b', 1)).toBeNull();
    expect(moveToGap(ids, 'x', 0)).toBeNull();
  });

  it('a gap outside the list stays at its edge', () => {
    expect(moveToGap(ids, 'a', 99)).toEqual(['b', 'c', 'd', 'a']);
  });
});

describe('sameOrder', () => {
  it('the same things in the same order', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameOrder(['a'], ['a', 'b'])).toBe(false);
  });
});

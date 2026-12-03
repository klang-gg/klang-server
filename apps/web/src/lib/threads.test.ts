import { MessageFlag, fromTimestamp, type Message, type Thread } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { serverHasUnread, useGatewayStore, visibleMentions } from './gateway-store.js';
import {
  followedThreadIdsOf,
  messageThreadOf,
  threadFromMessage,
  threadsFromReady,
  withFollowedThreads,
  withThread,
  withThreadMessage,
} from './threads.js';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const recent = (msAgo: number): string => fromTimestamp(now - msAgo).toString();

function thread(id: string, extra: Partial<Thread> = {}): Thread {
  return {
    id,
    guildId: 'g1',
    parentId: 'c1',
    name: `Thread ${id}`,
    ownerId: 'u1',
    locked: false,
    messageCount: 0,
    lastMessageId: recent(60_000),
    ...extra,
  };
}

describe('what the store keeps of threads', () => {
  it('merges what arrives with what was known, without losing who opened it', () => {
    const known = withThread({}, thread('t1'));
    const fromSummary = withThread(known, thread('t1', { ownerId: null, messageCount: 3 }));
    expect(fromSummary['t1']?.ownerId).toBe('u1');
    expect(fromSummary['t1']?.messageCount).toBe(3);
  });

  it('the same object when nothing changes, so its rows don’t repaint', () => {
    const known = withThread({}, thread('t1'));
    expect(withThread(known, thread('t1', { following: true }))).toBe(known);
  });

  it('a message moves its count and its last activity; deleting one, only the count', () => {
    const known = withThread({}, thread('t1', { messageCount: 1 }));
    const later = recent(0);
    const after = withThreadMessage(known, 't1', later, 1);
    expect(after['t1']).toMatchObject({ messageCount: 2, lastMessageId: later });
    const deleted = withThreadMessage(after, 't1', later, -1);
    expect(deleted['t1']).toMatchObject({ messageCount: 1, lastMessageId: later });
    // An unknown thread: nothing (its message isn't loaded anywhere either).
    expect(withThreadMessage(known, 'other', later, 1)).toBe(known);
  });

  it('the READY’s followed threads are known and followed', () => {
    const state = threadsFromReady([
      { id: 'g1', threads: [thread('t1'), thread('t2', { parentId: 'c2' })] },
      { id: 'g2' },
    ]);
    expect(Object.keys(state.threads).sort()).toEqual(['t1', 't2']);
    expect(state.followedThreads).toEqual({ t1: true, t2: true });
  });

  it('the threads known before the READY stay, unfollowed, unless their server is gone', () => {
    // The open channel's first page arrives before the READY and brings a thread you don't
    // follow: replacing it left its “N replies” unable to open the thread (nor read it).
    const known = {
      fromPage: thread('fromPage', { ownerId: null }),
      leftServer: thread('leftServer', { guildId: 'gone' }),
    };
    const state = threadsFromReady([{ id: 'g1', threads: [thread('t1')] }], known);
    expect(Object.keys(state.threads).sort()).toEqual(['fromPage', 't1']);
    expect(state.followedThreads).toEqual({ t1: true });
  });
});

describe('the followed threads under a channel', () => {
  it('only the active ones you follow of that channel, the latest activity first', () => {
    const state = {
      threads: {
        old: thread('old', { lastMessageId: recent(8 * DAY) }),
        a: thread('a', { lastMessageId: recent(2 * DAY) }),
        b: thread('b', { lastMessageId: recent(60_000) }),
        notFollowed: thread('notFollowed'),
        elsewhere: thread('elsewhere', { parentId: 'c2' }),
      },
      followedThreads: { old: true, a: true, b: true, elsewhere: true } as Record<string, true>,
    };
    expect(followedThreadIdsOf(state, 'c1', now)).toEqual(['b', 'a']);
  });
});

describe('a message’s thread', () => {
  const message = {
    id: 'm1',
    channelId: 'c1',
    guildId: 'g1',
    flags: MessageFlag.HAS_THREAD,
    thread: {
      id: 'm1',
      name: 'From the page',
      messageCount: 2,
      lastMessageId: null,
      locked: false,
    },
  } as unknown as Message;

  it('the store’s if known (it moves with its messages), else its own summary', () => {
    expect(messageThreadOf(message, {})?.name).toBe('From the page');
    const known = withThread({}, thread('m1', { name: 'Live', parentId: 'c1' }));
    expect(messageThreadOf(message, known)?.name).toBe('Live');
    // A thread just created arrives before the message knows it has one.
    expect(messageThreadOf({ ...message, flags: 0, thread: undefined }, known)?.name).toBe('Live');
    expect(messageThreadOf({ ...message, flags: 0, thread: undefined }, {})).toBeNull();
  });

  it('a summary turns into a thread of the message’s channel and server', () => {
    expect(threadFromMessage(message)).toMatchObject({
      id: 'm1',
      parentId: 'c1',
      guildId: 'g1',
      ownerId: null,
    });
  });
});

describe('unreads and mentions of the followed threads', () => {
  beforeEach(() => {
    useGatewayStore.getState().reset();
  });

  function setUp() {
    useGatewayStore.setState({
      servers: [
        {
          id: 'g1',
          channels: [{ id: 'c1', type: 'text' }],
          me: { roleIds: [] },
        } as never,
      ],
      lastMessages: { c1: '100' },
      readStates: { c1: { lastReadMessageId: '100', mentionCount: 0 } },
    });
  }

  it('a message in a followed thread lights the server; in one not followed, no', () => {
    setUp();
    const store = useGatewayStore.getState();
    store.rememberThreads([thread('t1'), thread('t2')]);
    store.onThreadFollow({ threadId: 't1', guildId: 'g1', parentId: 'c1', following: true });
    const read = recent(30_000);
    useGatewayStore.setState({
      readStates: {
        ...useGatewayStore.getState().readStates,
        t1: { lastReadMessageId: read, mentionCount: 0 },
        t2: { lastReadMessageId: read, mentionCount: 0 },
      },
    });
    const later = recent(0);
    store.onThreadMessage({ id: later, channelId: 't2' } as Message, false, false);
    expect(serverHasUnread(useGatewayStore.getState(), 'g1')).toBe(false);
    expect(useGatewayStore.getState().threads['t2']?.messageCount).toBe(1);

    store.onThreadMessage({ id: later, channelId: 't1' } as Message, false, false);
    expect(serverHasUnread(useGatewayStore.getState(), 'g1')).toBe(true);
  });

  it('a mention in a followed thread counts for the server, with its channel’s mute', () => {
    setUp();
    const store = useGatewayStore.getState();
    store.rememberThreads([thread('t1')]);
    store.onThreadFollow({ threadId: 't1', guildId: 'g1', parentId: 'c1', following: true });
    store.onThreadMessage({ id: recent(0), channelId: 't1' } as Message, false, true);
    expect(visibleMentions(useGatewayStore.getState())).toBe(1);
    // The channel muted: its thread's unreads don't light the server either.
    useGatewayStore.setState({ mutedChannels: { c1: Number.MAX_SAFE_INTEGER } });
    expect(serverHasUnread(useGatewayStore.getState(), 'g1')).toBe(false);
  });

  it('a followed thread revived by a message goes back under its channel, unread', () => {
    setUp();
    const store = useGatewayStore.getState();
    const asleep = thread('t1', { lastMessageId: recent(8 * DAY) });
    // Followed but inactive (from a list): not under its channel.
    store.rememberThreads([{ ...asleep, following: true }]);
    useGatewayStore.setState({
      readStates: {
        ...useGatewayStore.getState().readStates,
        t1: { lastReadMessageId: asleep.lastMessageId, mentionCount: 0 },
      },
    });
    expect(followedThreadIdsOf(useGatewayStore.getState(), 'c1', now)).toEqual([]);
    const revived = recent(0);
    store.onThreadFollow({
      threadId: 't1',
      guildId: 'g1',
      parentId: 'c1',
      following: true,
      revived: true,
      thread: { ...asleep, lastMessageId: revived, messageCount: 1, following: true },
    });
    expect(followedThreadIdsOf(useGatewayStore.getState(), 'c1')).toEqual(['t1']);
    expect(serverHasUnread(useGatewayStore.getState(), 'g1')).toBe(true);
  });

  it('unfollowing takes it out; deleting forgets it', () => {
    setUp();
    const store = useGatewayStore.getState();
    store.rememberThreads([thread('t1')]);
    store.onThreadFollow({ threadId: 't1', guildId: 'g1', parentId: 'c1', following: true });
    store.onThreadFollow({ threadId: 't1', guildId: 'g1', parentId: 'c1', following: false });
    expect(useGatewayStore.getState().followedThreads).toEqual({});
    store.onThreadDelete('t1');
    expect(useGatewayStore.getState().threads).toEqual({});
  });
});

describe('mark as read with the threads under it', () => {
  it('adds the active threads you follow of those channels, and nothing else', () => {
    const state = {
      threads: {
        mine: thread('mine'),
        quiet: thread('quiet', { lastMessageId: recent(8 * DAY) }),
        notFollowed: thread('notFollowed'),
        elsewhere: thread('elsewhere', { parentId: 'c9' }),
      },
      followedThreads: { mine: true, quiet: true, elsewhere: true } as Record<string, true>,
    };
    expect(withFollowedThreads(state, ['c1', 'c2'], now)).toEqual(['c1', 'c2', 'mine']);
    // Without threads under them, the same channels.
    expect(withFollowedThreads(state, ['c2'], now)).toEqual(['c2']);
  });
});

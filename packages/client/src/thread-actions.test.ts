import { Permission, type Message, type Thread } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { useGatewayStore } from './gateway-store.js';
import { threadMenuEntries } from './menu-entries.js';
import { useTestPlatform } from './testing.js';
import { setFollowingThread, updateThread } from './thread-actions.js';
import { starterMessageIn } from './threads.js';

function thread(extra: Partial<Thread> = {}): Thread {
  return {
    id: 't1',
    guildId: 'g1',
    parentId: 'c1',
    name: 'Release plan',
    ownerId: 'u1',
    locked: false,
    messageCount: 0,
    lastMessageId: null,
    ...extra,
  };
}

const message = (id: string) => ({ id, channelId: 'c1' }) as unknown as Message;
const permissions = (...bits: bigint[]): string =>
  bits.reduce((all, bit) => all | bit, 0n).toString();

describe('the message a thread was born from', () => {
  it('is found in any loaded page of its channel, by the thread’s id', () => {
    const loaded = {
      pages: [
        [message('m3'), message('m2')],
        [message('t1'), message('m0')],
      ],
    };
    expect(starterMessageIn(loaded, 't1')?.id).toBe('t1');
  });

  it('is not there when the pages don’t have it, or nothing is loaded', () => {
    expect(starterMessageIn({ pages: [[message('m1')]] }, 't1')).toBeUndefined();
    expect(starterMessageIn(undefined, 't1')).toBeUndefined();
  });
});

describe('a thread’s menu', () => {
  const write = permissions(Permission.SEND_MESSAGES_IN_THREADS);
  const manage = permissions(Permission.SEND_MESSAGES_IN_THREADS, Permission.MANAGE_THREADS);

  it('MANAGE_THREADS renames, locks and deletes any thread, locked or not', () => {
    const entries = { rename: true, lock: true, delete: true };
    expect(
      threadMenuEntries({ thread: thread(), channel: { permissions: manage }, myId: 'u2' }),
    ).toEqual(entries);
    expect(
      threadMenuEntries({
        thread: thread({ locked: true }),
        channel: { permissions: manage },
        myId: 'u2',
      }),
    ).toEqual(entries);
  });

  it('whoever opened it renames it while they can write in it, and nothing else', () => {
    expect(
      threadMenuEntries({ thread: thread(), channel: { permissions: write }, myId: 'u1' }),
    ).toEqual({ rename: true, lock: false, delete: false });
    // Locked, they can't write in it, so they can't rename it either.
    expect(
      threadMenuEntries({
        thread: thread({ locked: true }),
        channel: { permissions: write },
        myId: 'u1',
      }).rename,
    ).toBe(false);
  });

  it('anyone else gets nothing (copying its id is for everyone, outside these)', () => {
    expect(
      threadMenuEntries({ thread: thread(), channel: { permissions: write }, myId: 'u2' }),
    ).toEqual({ rename: false, lock: false, delete: false });
    expect(
      threadMenuEntries({
        thread: thread({ ownerId: null }),
        channel: { permissions: write },
        myId: undefined,
      }).rename,
    ).toBe(false);
  });
});

describe('following a thread and changing it', () => {
  beforeEach(() => {
    useGatewayStore.setState({ threads: {}, followedThreads: {} });
  });

  it('follows at once and stays followed when the API agrees', async () => {
    const calls: string[] = [];
    useTestPlatform({
      request: (url, init) => {
        calls.push(`${init.method} ${url}`);
        return Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve(null) });
      },
    });
    const following = setFollowingThread(thread(), true);
    expect(useGatewayStore.getState().followedThreads['t1']).toBe(true);
    await following;
    expect(useGatewayStore.getState().followedThreads['t1']).toBe(true);
    expect(calls).toEqual(['PUT http://api.test/api/v1/channels/t1/members/@me']);
  });

  it('goes back when the API refuses, and says so', async () => {
    useTestPlatform();
    useGatewayStore.setState({ threads: { t1: thread() }, followedThreads: { t1: true } });
    await expect(setFollowingThread(thread(), false)).rejects.toThrow();
    expect(useGatewayStore.getState().followedThreads['t1']).toBe(true);
  });

  it('a rename puts the API’s thread in the store', async () => {
    useTestPlatform({
      request: (_url, init) =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(thread(JSON.parse(init.body ?? '{}') as Partial<Thread>)),
        }),
    });
    await updateThread('t1', { name: 'Friday plan' });
    expect(useGatewayStore.getState().threads['t1']?.name).toBe('Friday plan');
  });
});

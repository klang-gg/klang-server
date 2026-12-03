import { describe, expect, it } from 'vitest';

import { createSubscriptionRegistry, guildChannel, userChannel } from './subscriptions.js';
import type { Subscriber } from './types.js';

/** A subscriber that only writes down what it's asked: no Valkey. */
function fakeSubscriber() {
  const calls: string[] = [];
  const subscriber: Subscriber = {
    subscribe: (...channels) => {
      calls.push(`+${channels.join(',')}`);
      return Promise.resolve();
    },
    unsubscribe: (...channels) => {
      calls.push(`-${channels.join(',')}`);
      return Promise.resolve();
    },
    on: () => undefined,
  };
  return { subscriber, calls };
}

function registry() {
  const { subscriber, calls } = fakeSubscriber();
  const subscriptions = createSubscriptionRegistry({
    subscriber,
    onUnsubscribeError: () => undefined,
  });
  return { subscriptions, calls };
}

describe('channel names', () => {
  it('are the ones the API publishes on', () => {
    expect(userChannel(5n)).toBe('user:5');
    expect(guildChannel('7')).toBe('guild:7');
  });
});

describe('createSubscriptionRegistry', () => {
  it('subscribes with the first local session and unsubscribes with the last', async () => {
    const { subscriptions, calls } = registry();

    await subscriptions.addUser(5n, 'a');
    await subscriptions.addUser(5n, 'b');
    expect(calls).toEqual(['+user:5']);
    expect([...(subscriptions.sessionsOfUser('5') ?? [])]).toEqual(['a', 'b']);

    expect(subscriptions.removeUser(5n, 'a')).toBe(false);
    expect(subscriptions.removeUser(5n, 'b')).toBe(true);
    expect(calls).toEqual(['+user:5', '-user:5']);
    expect(subscriptions.sessionsOfUser('5')).toBeUndefined();
  });

  it('adds all the guilds at once and subscribes only to the new ones', async () => {
    const { subscriptions, calls } = registry();

    await subscriptions.addGuilds([1n, 2n], 'a');
    await subscriptions.addGuilds([2n, 3n], 'b');
    expect(calls).toEqual(['+guild:1,guild:2', '+guild:3']);
    expect(subscriptions.hasGuild('2')).toBe(true);
    expect([...(subscriptions.sessionsOfGuild('2') ?? [])]).toEqual(['a', 'b']);
  });

  it('releasing a guild leaves the others; releasing all, every one of the session', async () => {
    const { subscriptions, calls } = registry();
    await subscriptions.addGuilds([1n, 2n], 'a');
    await subscriptions.addGuilds([2n], 'b');
    calls.length = 0;

    subscriptions.releaseGuild('a', '1');
    expect(calls).toEqual(['-guild:1']);
    expect(subscriptions.hasGuild('1')).toBe(false);

    subscriptions.releaseAllGuilds('b');
    // Guild 2 still has `a`: nobody unsubscribes.
    expect(calls).toEqual(['-guild:1']);
    subscriptions.releaseAllGuilds('a');
    expect(calls).toEqual(['-guild:1', '-guild:2']);
    expect(subscriptions.hasGuild('2')).toBe(false);
  });

  it('a failed unsubscribe goes to `onUnsubscribeError`', async () => {
    const errors: unknown[] = [];
    const subscriptions = createSubscriptionRegistry({
      subscriber: {
        subscribe: () => Promise.resolve(),
        unsubscribe: () => Promise.reject(new Error('down')),
        on: () => undefined,
      },
      onUnsubscribeError: (error) => errors.push(error),
    });
    await subscriptions.addGuilds([1n], 'a');
    subscriptions.releaseGuild('a', '1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(errors).toHaveLength(1);
  });
});

import { GatewayEvent } from '@klang/protocol';
import type { Message, Reactor } from '@klang/shared';
import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vitest';

import { useGatewayStore } from './gateway-store.js';
import { GatewayClient } from './gateway.js';
import { messagesKey, removeReactionsOptions, type ReactionRemoval } from './messages.js';
import { reactorsKey, type ReactorsPage } from './reactions.js';

/**
 * Removing other people's reactions on the client (docs/03, removing others'
 * reactions): the three events as they reach the client's gateway, and what whoever removes them
 * does when the API answers. What has to stay right: the counts, "yours" and the list of who
 * has reacted, also with the repeated echo.
 */
const CHANNEL = '10';
const MESSAGE = '20';
const OTHER = '21';
const SERVER = '1';
const ME = '100';

const user = (id: string): Reactor =>
  ({ id, displayName: `P${id}`, nickname: null }) as unknown as Reactor;

/**
 * A message with 👍 from 3 (yours included), ❤️ from 2 and a server emoji from 1, and another
 * message next to it with 👍 from 1. The who-lists of the first one's two emojis, loaded.
 */
function scene(): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(messagesKey(CHANNEL), {
    pages: [
      [
        {
          id: MESSAGE,
          reactions: [
            { emoji: '👍', count: 3, me: true },
            { emoji: '❤️', count: 2, me: false },
            { emoji: 'fiesta:99', count: 1, me: false },
          ],
        } as unknown as Message,
        { id: OTHER, reactions: [{ emoji: '👍', count: 1, me: false }] } as unknown as Message,
      ],
    ],
    pageParams: [null],
  });
  const list = (ids: string[]): { pages: ReactorsPage[]; pageParams: null[] } => ({
    pages: [{ users: ids.map(user), next: null }],
    pageParams: [null],
  });
  queryClient.setQueryData(reactorsKey(CHANNEL, MESSAGE, '👍'), list(['50', ME, '200']));
  queryClient.setQueryData(reactorsKey(CHANNEL, MESSAGE, '❤️'), list(['50', '200']));
  // Requested with another name of the same server emoji (it was renamed afterwards).
  queryClient.setQueryData(reactorsKey(CHANNEL, MESSAGE, 'fiestuki:99'), list(['50']));
  queryClient.setQueryData(reactorsKey(CHANNEL, OTHER, '👍'), list(['50']));
  return queryClient;
}

function reactions(queryClient: QueryClient, id = MESSAGE): Message['reactions'] {
  const cache = queryClient.getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL));
  return cache?.pages[0]?.find((m) => m.id === id)?.reactions ?? [];
}

function who(queryClient: QueryClient, emoji: string, id = MESSAGE): string[] | undefined {
  return queryClient
    .getQueryData<{ pages: ReactorsPage[] }>(reactorsKey(CHANNEL, id, emoji))
    ?.pages.flatMap((p) => p.users.map((x) => x.id));
}

/** A gateway client with the cache set, which is given events as if from the socket. */
function client(queryClient: QueryClient) {
  const gateway = new GatewayClient();
  gateway.attach(queryClient);
  const event = (t: GatewayEvent, d: unknown): void => {
    (gateway as unknown as { onDispatch: (frame: unknown) => void }).onDispatch({
      op: 0,
      s: 1,
      t,
      d,
    });
  };
  return event;
}

describe('the events for removing other people’s reactions', () => {
  afterEach(() => {
    useGatewayStore.setState({ user: null });
  });

  it('MESSAGE_REACTION_REMOVE of someone else (a moderator removes it): subtracts one and takes it out of the list', () => {
    const queryClient = scene();
    const event = client(queryClient);
    event(GatewayEvent.MESSAGE_REACTION_REMOVE, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      userId: '200',
      emoji: '👍',
    });
    expect(reactions(queryClient)[0]).toEqual({ emoji: '👍', count: 2, me: true });
    expect(who(queryClient, '👍')).toEqual(['50', ME]);
  });

  it('MESSAGE_REACTION_REMOVE of yours, removed by someone else: "yours" turns off, once', () => {
    useGatewayStore.setState({ user: { id: ME } as never });
    const queryClient = scene();
    const event = client(queryClient);
    const removed = {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      userId: ME,
      emoji: '👍',
    };
    event(GatewayEvent.MESSAGE_REACTION_REMOVE, removed);
    event(GatewayEvent.MESSAGE_REACTION_REMOVE, removed);
    expect(reactions(queryClient)[0]).toEqual({ emoji: '👍', count: 2, me: false });
    expect(who(queryClient, '👍')).toEqual(['50', '200']);
  });

  it('MESSAGE_REACTION_REMOVE_EMOJI: that chip goes with its "yours" and its list; the rest, the same', () => {
    const queryClient = scene();
    const event = client(queryClient);
    const removed = { messageId: MESSAGE, channelId: CHANNEL, guildId: SERVER, emoji: '👍' };
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, removed);
    // The repeated echo changes nothing.
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, removed);
    expect(reactions(queryClient)).toEqual([
      { emoji: '❤️', count: 2, me: false },
      { emoji: 'fiesta:99', count: 1, me: false },
    ]);
    expect(who(queryClient, '👍')).toEqual([]);
    expect(who(queryClient, '❤️')).toEqual(['50', '200']);
    // The other message isn't touched.
    expect(reactions(queryClient, OTHER)).toEqual([{ emoji: '👍', count: 1, me: false }]);
    expect(who(queryClient, '👍', OTHER)).toEqual(['50']);
  });

  it('MESSAGE_REACTION_REMOVE_EMOJI of a server emoji: it is recognized by its id', () => {
    const queryClient = scene();
    const event = client(queryClient);
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      emoji: 'fiesta:99',
    });
    expect(reactions(queryClient).map((r) => r.emoji)).toEqual(['👍', '❤️']);
    expect(who(queryClient, 'fiestuki:99')).toEqual([]);
  });

  it('MESSAGE_REACTION_REMOVE_ALL: the message without any and its lists empty; the one next to it, the same', () => {
    const queryClient = scene();
    const event = client(queryClient);
    const removed = { messageId: MESSAGE, channelId: CHANNEL, guildId: SERVER };
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_ALL, removed);
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_ALL, removed);
    expect(reactions(queryClient)).toEqual([]);
    for (const emoji of ['👍', '❤️', 'fiestuki:99']) expect(who(queryClient, emoji)).toEqual([]);
    expect(reactions(queryClient, OTHER)).toEqual([{ emoji: '👍', count: 1, me: false }]);
    expect(who(queryClient, '👍', OTHER)).toEqual(['50']);
  });

  it('afterwards, a new reaction counts from zero again', () => {
    const queryClient = scene();
    const event = client(queryClient);
    event(GatewayEvent.MESSAGE_REACTION_REMOVE_ALL, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
    });
    event(GatewayEvent.MESSAGE_REACTION_ADD, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      userId: '200',
      emoji: '👍',
    });
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: false }]);
  });

  it('a list being requested is emptied with what arrives (which may be older)', async () => {
    const queryClient = new QueryClient();
    const key = reactorsKey(CHANNEL, MESSAGE, '👍');
    let answer: (page: ReactorsPage) => void = () => undefined;
    const requested = queryClient.infiniteQuery({
      queryKey: key,
      initialPageParam: null as string | null,
      queryFn: () =>
        new Promise<ReactorsPage>((done) => {
          answer = done;
        }),
      getNextPageParam: () => undefined,
    });
    client(queryClient)(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      emoji: '👍',
    });
    answer({ users: [user('50')], next: null });
    await requested;
    await new Promise((done) => setTimeout(done, 0));
    expect(who(queryClient, '👍')).toEqual([]);
  });
});

describe('whoever removes them, when the API answers', () => {
  const remove = async (queryClient: QueryClient, request: ReactionRemoval) => {
    const done: ReactionRemoval[] = [];
    const observer = new MutationObserver(
      queryClient,
      removeReactionsOptions(queryClient, CHANNEL, (q) => {
        done.push(q);
        return Promise.resolve();
      }),
    );
    await observer.mutate(request);
    return done;
  };

  it('one person’s: leaves the list right away; the number is subtracted by the event, once', async () => {
    const queryClient = scene();
    const done = await remove(queryClient, { messageId: MESSAGE, emoji: '👍', userId: '200' });
    expect(done).toEqual([{ messageId: MESSAGE, emoji: '👍', userId: '200' }]);
    expect(who(queryClient, '👍')).toEqual(['50', ME]);
    expect(reactions(queryClient)[0]).toEqual({ emoji: '👍', count: 3, me: true });
    // The echo arrives: it subtracts one, and the list was already right.
    client(queryClient)(GatewayEvent.MESSAGE_REACTION_REMOVE, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      userId: '200',
      emoji: '👍',
    });
    expect(reactions(queryClient)[0]).toEqual({ emoji: '👍', count: 2, me: true });
    expect(who(queryClient, '👍')).toEqual(['50', ME]);
  });

  it('all of one emoji: the chip goes right away, and the echo changes nothing', async () => {
    const queryClient = scene();
    await remove(queryClient, { messageId: MESSAGE, emoji: '❤️' });
    expect(reactions(queryClient).map((r) => r.emoji)).toEqual(['👍', 'fiesta:99']);
    expect(who(queryClient, '❤️')).toEqual([]);
    client(queryClient)(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI, {
      messageId: MESSAGE,
      channelId: CHANNEL,
      guildId: SERVER,
      emoji: '❤️',
    });
    expect(reactions(queryClient).map((r) => r.emoji)).toEqual(['👍', 'fiesta:99']);
  });

  it('all of the message: none right away', async () => {
    const queryClient = scene();
    await remove(queryClient, { messageId: MESSAGE, emoji: null });
    expect(reactions(queryClient)).toEqual([]);
    expect(who(queryClient, '👍')).toEqual([]);
    expect(reactions(queryClient, OTHER)).toHaveLength(1);
  });

  it('if the API says no, nothing is touched', async () => {
    const queryClient = scene();
    const observer = new MutationObserver(
      queryClient,
      removeReactionsOptions(queryClient, CHANNEL, () => Promise.reject(new Error('403'))),
    );
    await expect(observer.mutate({ messageId: MESSAGE, emoji: null })).rejects.toThrow('403');
    expect(reactions(queryClient)).toHaveLength(3);
    expect(who(queryClient, '👍')).toEqual(['50', ME, '200']);
  });
});

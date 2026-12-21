import type { Message } from '@klang/shared';
import { InfiniteQueryObserver, MutationObserver, QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  applyReaction,
  catchUpWithReady,
  isAwayFromPresent,
  messagesKey,
  messagesQueryOptions,
  toggleReactionOptions,
  isReactionInFlight,
  receiveMessage,
  type ReactionToggle,
} from './messages.js';
import { isNewReaction } from './reactions.js';

const CHANNEL = '10';
const MESSAGE = '20';

function withMessage(): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(messagesKey(CHANNEL), {
    pages: [[{ id: MESSAGE, reactions: [] } as unknown as Message]],
    pageParams: [null],
  });
  return queryClient;
}

function reactions(queryClient: QueryClient): Message['reactions'] {
  const cache = queryClient.getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL));
  return cache?.pages[0]?.[0]?.reactions ?? [];
}

const change = (added: boolean, mine: boolean): Parameters<typeof applyReaction>[1] => ({
  channelId: CHANNEL,
  messageId: MESSAGE,
  emoji: '👍',
  added,
  mine,
});

describe('applyReaction', () => {
  it('my reaction counts once even if the event arrives repeated', () => {
    const queryClient = withMessage();
    applyReaction(queryClient, change(true, true));
    applyReaction(queryClient, change(true, true));
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: true }]);

    applyReaction(queryClient, change(false, true));
    applyReaction(queryClient, change(false, true));
    expect(reactions(queryClient)).toEqual([]);
  });

  it('other people’s add up without touching whether it is mine', () => {
    const queryClient = withMessage();
    applyReaction(queryClient, change(true, true));
    applyReaction(queryClient, change(true, false));
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 2, me: true }]);

    applyReaction(queryClient, change(false, false));
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: true }]);
  });
});

describe('applyReaction with server emojis', () => {
  it('recognizes the same reaction by the id even if the name does not match', () => {
    const queryClient = withMessage();
    applyReaction(queryClient, { ...change(true, false), emoji: 'fiesta:99' });
    // The API stored it with its real name: it's the same one.
    applyReaction(queryClient, { ...change(true, true), emoji: 'fiestuki:99' });
    expect(reactions(queryClient)).toEqual([{ emoji: 'fiesta:99', count: 2, me: true }]);
    applyReaction(queryClient, { ...change(false, false), emoji: 'a:fiesta:99' });
    expect(reactions(queryClient)).toEqual([{ emoji: 'fiesta:99', count: 1, me: true }]);
  });

  it('marks as new only the chip that is created, not the one that was already there', () => {
    const queryClient = withMessage();
    applyReaction(queryClient, { ...change(true, false), emoji: '🎉' });
    expect(isNewReaction(MESSAGE, '🎉')).toBe(true);
    expect(isNewReaction(MESSAGE, '🦊')).toBe(false);
    // Later (after the window), it no longer is: when it mounts again, it doesn't jump.
    expect(isNewReaction(MESSAGE, '🎉', Date.now() + 5_000)).toBe(false);
  });
});

/** A request that answers when told to. */
function manualRequests() {
  const pending: { reaction: ReactionToggle; ok: () => void; fail: (e: Error) => void }[] = [];
  const request = vi.fn(
    (reaction: ReactionToggle) =>
      new Promise<void>((ok, fail) => {
        pending.push({
          reaction,
          ok: () => {
            ok();
          },
          fail,
        });
      }),
  );
  return { request, pending };
}

const tick = () => new Promise((done) => setTimeout(done, 0));

describe('reacting instantly', () => {
  const react =
    (queryClient: QueryClient, options: Parameters<typeof toggleReactionOptions>[2]) =>
    (remove: boolean) =>
      new MutationObserver(queryClient, toggleReactionOptions(queryClient, CHANNEL, options))
        .mutate({ messageId: MESSAGE, emoji: '👍', remove })
        .catch(() => undefined);

  it('the chip changes before the API answers, and the echo does not count it again', async () => {
    const queryClient = withMessage();
    const { request, pending } = manualRequests();
    void react(queryClient, { request })(false);

    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: true }]);
    expect(isReactionInFlight(MESSAGE, '👍')).toBe(true);

    await tick();
    pending[0]?.ok();
    await tick();
    expect(isReactionInFlight(MESSAGE, '👍')).toBe(false);
    // The event of yours that arrives later: idempotent.
    applyReaction(queryClient, change(true, true));
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: true }]);
  });

  it('if it fails, it is undone and reported', async () => {
    const queryClient = withMessage();
    applyReaction(queryClient, change(true, false));
    const { request, pending } = manualRequests();
    const onFailure = vi.fn();
    void react(queryClient, { request, onFailure })(false);
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 2, me: true }]);

    await tick();
    pending[0]?.fail(new Error('Vas demasiado rápido.'));
    await tick();
    expect(reactions(queryClient)).toEqual([{ emoji: '👍', count: 1, me: false }]);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(isReactionInFlight(MESSAGE, '👍')).toBe(false);
  });

  it('add and remove in a row go in order, and what you click last stays', async () => {
    const queryClient = withMessage();
    const { request, pending } = manualRequests();
    const click = react(queryClient, { request });
    void click(false);
    void click(true);
    // Both clicks are seen already: added and removed.
    expect(reactions(queryClient)).toEqual([]);

    await tick();
    // The second waits for the first (queued per channel).
    expect(request).toHaveBeenCalledTimes(1);
    expect(pending[0]?.reaction.remove).toBe(false);
    pending[0]?.ok();
    await tick();
    // While the second is on its way it's still in flight, and the gateway doesn't apply the
    // first one's echo (gateway.ts): the chip doesn't light up for a moment.
    expect(isReactionInFlight(MESSAGE, '👍')).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(pending[1]?.reaction.remove).toBe(true);
    pending[1]?.ok();
    await tick();
    expect(isReactionInFlight(MESSAGE, '👍')).toBe(false);
    expect(reactions(queryClient)).toEqual([]);
  });

  it('if the first of two fails, the state stays the server’s', async () => {
    const queryClient = withMessage();
    const { request, pending } = manualRequests();
    const click = react(queryClient, { request });
    void click(false);
    void click(true);
    await tick();
    // Adding fails: undoing it changes nothing (the second click already removed it)…
    pending[0]?.fail(new Error('No.'));
    await tick();
    expect(reactions(queryClient)).toEqual([]);
    // …and removing one that isn't there is a 204 without an event: the server doesn't have it either.
    pending[1]?.ok();
    await tick();
    expect(reactions(queryClient)).toEqual([]);
  });
});

describe('receiveMessage after jumping to an old message', () => {
  const message = (id: string) => ({ id, channelId: CHANNEL, nonce: null }) as unknown as Message;
  /** An `around` page with all its later ones: there's still present to load. */
  const farAway = (): QueryClient => {
    const queryClient = new QueryClient();
    const page = Array.from({ length: 50 }, (_, i) => message(String(1000 - i)));
    queryClient.setQueryData(messagesKey(CHANNEL), {
      pages: [page],
      pageParams: [{ around: '975' }],
    });
    return queryClient;
  };
  const ids = (queryClient: QueryClient) =>
    queryClient
      .getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL))
      ?.pages.flat()
      .map((m) => m.id);

  it('away from the present, what arrives is not stuck on top (it would leave a gap)', () => {
    const queryClient = farAway();
    expect(isAwayFromPresent(queryClient, CHANNEL)).toBe(true);
    receiveMessage(queryClient, message('5000'));
    expect(ids(queryClient)).not.toContain('5000');
  });

  it('if the jump already reaches the present, it is stuck on top, and stays at the present', () => {
    const queryClient = new QueryClient();
    // Few after the center: the page reaches the latest.
    queryClient.setQueryData(messagesKey(CHANNEL), {
      pages: [[message('30'), message('20'), message('10')]],
      pageParams: [{ around: '20' }],
    });
    expect(isAwayFromPresent(queryClient, CHANNEL)).toBe(false);
    receiveMessage(queryClient, message('40'));
    expect(ids(queryClient)?.[0]).toBe('40');
    expect(isAwayFromPresent(queryClient, CHANNEL)).toBe(false);
  });
});

describe('catchUpWithReady: what was sent between the history and the first READY', () => {
  const message = (id: string) => ({ id, channelId: CHANNEL, nonce: null }) as unknown as Message;
  /** A cache with its own request, counted, that returns what `pages` says at each call. */
  const withHistory = (pages: Message[][]) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi.fn(() => Promise.resolve(pages.shift() ?? []));
    return { queryClient, queryFn };
  };
  const ids = (queryClient: QueryClient) =>
    queryClient
      .getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL))
      ?.pages.flat()
      .map((m) => m.id);
  const load = (queryClient: QueryClient, queryFn: () => Promise<Message[]>) =>
    queryClient.infiniteQuery({
      queryKey: messagesKey(CHANNEL),
      queryFn,
      initialPageParam: null,
      staleTime: Infinity,
    });

  it('a page older than the READY is asked for again, and brings what was missing', async () => {
    const { queryClient, queryFn } = withHistory([[], [message('30')]]);
    await load(queryClient, queryFn);
    await catchUpWithReady(queryClient, () => '30');
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(ids(queryClient)).toEqual(['30']);
  });

  it('a page already up to date is not asked for again', async () => {
    const { queryClient, queryFn } = withHistory([[message('30'), message('20')]]);
    await load(queryClient, queryFn);
    await catchUpWithReady(queryClient, () => '30');
    await catchUpWithReady(queryClient, () => undefined);
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('a page still on its way is waited for, not doubled, and then compared', async () => {
    let answer: (page: Message[]) => void = () => undefined;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi
      .fn<() => Promise<Message[]>>()
      .mockImplementationOnce(() => new Promise((done) => (answer = done)))
      .mockImplementation(() => Promise.resolve([message('40'), message('30')]));
    void load(queryClient, queryFn);
    const caughtUp = catchUpWithReady(queryClient, () => '40');
    expect(queryFn).toHaveBeenCalledTimes(1);
    answer([message('30')]);
    await caughtUp;
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(ids(queryClient)).toEqual(['40', '30']);
  });

  it('away from the present (a jump), nothing is asked for', async () => {
    const queryClient = new QueryClient();
    const page = Array.from({ length: 50 }, (_, i) => message(String(1000 - i)));
    queryClient.setQueryData(messagesKey(CHANNEL), {
      pages: [page],
      pageParams: [{ around: '975' }],
    });
    const refetch = vi.spyOn(queryClient, 'refetchQueries');
    await catchUpWithReady(queryClient, () => '5000');
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe('a history left stale by a gap (a new READY) is asked for again when opened', () => {
  const message = (id: string) => ({ id, channelId: CHANNEL, nonce: null }) as unknown as Message;
  const ids = (queryClient: QueryClient) =>
    queryClient
      .getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL))
      ?.pages.flat()
      .map((m) => m.id);
  /** A cached history, nobody looking at it, and the request it would make, counted. */
  const cached = (fresh: Message[]) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(messagesKey(CHANNEL), {
      pages: [[message('20')]],
      pageParams: [null],
    });
    const queryFn = vi.fn(() => Promise.resolve(fresh));
    return { queryClient, queryFn };
  };
  /** Opening the conversation: an observer with the hook's options, mounting. */
  const open = (queryClient: QueryClient, queryFn: () => Promise<Message[]>) => {
    const observer = new InfiniteQueryObserver(queryClient, {
      ...messagesQueryOptions(CHANNEL),
      queryFn,
    });
    return observer.subscribe(() => undefined);
  };

  it('without a gap, opening it asks for nothing: the gateway kept it up to date', async () => {
    const { queryClient, queryFn } = cached([message('30'), message('20')]);
    const close = open(queryClient, queryFn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryFn).not.toHaveBeenCalled();
    close();
  });

  it('after a gap, opening it asks for it again and brings what arrived meanwhile', async () => {
    const { queryClient, queryFn } = cached([message('30'), message('20')]);
    // What gateway.ts does on a new READY: the active ones now, the rest marked.
    await queryClient.invalidateQueries({ queryKey: ['channels'] });
    expect(queryFn).not.toHaveBeenCalled();

    const close = open(queryClient, queryFn);
    await vi.waitFor(() => {
      expect(ids(queryClient)).toEqual(['30', '20']);
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
    close();
    // Once asked for, opening it again asks for nothing.
    const again = open(queryClient, queryFn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryFn).toHaveBeenCalledTimes(1);
    again();
  });

  it("a message that arrives through the gateway meanwhile doesn't make it forget the gap", async () => {
    const { queryClient, queryFn } = cached([message('40'), message('30'), message('20')]);
    await queryClient.invalidateQueries({ queryKey: ['channels'] });
    // After the READY: it lands in the cached history, but 30 (during the gap) is still missing.
    receiveMessage(queryClient, message('40'));
    expect(ids(queryClient)).toEqual(['40', '20']);
    expect(queryClient.getQueryState(messagesKey(CHANNEL))?.isInvalidated).toBe(true);

    const close = open(queryClient, queryFn);
    await vi.waitFor(() => {
      expect(ids(queryClient)).toEqual(['40', '30', '20']);
    });
    close();
  });
});

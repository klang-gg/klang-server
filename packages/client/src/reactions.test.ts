import type { Reactor } from '@klang/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import {
  applyReactor,
  rollCount,
  reactorsKey,
  reactionBump,
  initialRollingCount,
  type ReactorsPage,
  type RollingCount,
} from './reactions.js';

describe('the rolling number', () => {
  it('does not roll on mount', () => {
    const wheel = initialRollingCount(3);
    expect(wheel.previous).toBeNull();
    expect(wheel.direction).toBeNull();
  });

  it('with the same number nothing changes (nor repaints)', () => {
    const wheel = initialRollingCount(3);
    expect(rollCount(wheel, 3)).toBe(wheel);
  });

  it('rolls up when going up and down when going down, each time anew', () => {
    const up = rollCount(initialRollingCount(1), 2);
    expect(up).toEqual({
      value: 2,
      previous: 1,
      direction: 'up',
      turn: 1,
    } satisfies RollingCount);
    const down = rollCount(up, 1);
    expect(down).toEqual({
      value: 1,
      previous: 2,
      direction: 'down',
      turn: 2,
    } satisfies RollingCount);
  });
});

describe('the chip bump', () => {
  it('tells yours from someone else’s, and removing does not bump', () => {
    expect(reactionBump({ count: 1, me: false }, { count: 2, me: true })).toBe('mine');
    expect(reactionBump({ count: 1, me: false }, { count: 2, me: false })).toBe('other');
    expect(reactionBump({ count: 2, me: true }, { count: 3, me: true })).toBe('other');
    expect(reactionBump({ count: 2, me: true }, { count: 1, me: false })).toBeNull();
    expect(reactionBump({ count: 2, me: false }, { count: 1, me: false })).toBeNull();
  });
});

describe('the list of who has reacted, kept up to date by the events', () => {
  const user = (id: string): Reactor =>
    ({ id, displayName: `P${id}`, nickname: null }) as unknown as Reactor;
  const key = reactorsKey('1', '2', '👍');
  const withPages = (pages: ReactorsPage[]): QueryClient => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(key, { pages, pageParams: pages.map(() => null) });
    return queryClient;
  };
  const ids = (queryClient: QueryClient) =>
    queryClient
      .getQueryData<{ pages: ReactorsPage[] }>(key)
      ?.pages.map((p) => p.users.map((x) => x.id));
  const change = (
    userId: string,
    added: boolean,
    known = true,
  ): Parameters<typeof applyReactor>[1] => ({
    channelId: '1',
    messageId: '2',
    emoji: '👍',
    userId,
    added,
    user: known ? user(userId) : null,
  });

  it('puts whoever arrives in their place by id, once', () => {
    const queryClient = withPages([{ users: [user('10'), user('30')], next: null }]);
    applyReactor(queryClient, change('20', true));
    applyReactor(queryClient, change('20', true));
    expect(ids(queryClient)).toEqual([['10', '20', '30']]);
  });

  it('what falls beyond what is loaded is not put in: it will arrive when scrolling down', () => {
    const queryClient = withPages([{ users: [user('10'), user('30')], next: '30' }]);
    applyReactor(queryClient, change('50', true));
    applyReactor(queryClient, change('20', true));
    expect(ids(queryClient)).toEqual([['10', '20', '30']]);
  });

  it('takes out whoever removes theirs', () => {
    const queryClient = withPages([
      { users: [user('10'), user('30')], next: '30' },
      { users: [user('40')], next: null },
    ]);
    applyReactor(queryClient, change('40', false));
    expect(ids(queryClient)).toEqual([['10', '30'], []]);
  });

  it('someone unknown is not made up: the list is requested again', () => {
    const queryClient = withPages([{ users: [user('10')], next: null }]);
    applyReactor(queryClient, change('20', true, false));
    expect(ids(queryClient)).toEqual([['10']]);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('if the list is being requested, the change is applied to what arrives (which may be older)', async () => {
    const queryClient = new QueryClient();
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
    applyReactor(queryClient, change('20', true));
    // The list from before that reaction arrives.
    answer({ users: [user('10')], next: null });
    await requested;
    await new Promise((done) => setTimeout(done, 0));
    expect(ids(queryClient)).toEqual([['10', '20']]);
  });

  it('without the list loaded, does nothing', () => {
    const queryClient = new QueryClient();
    applyReactor(queryClient, change('20', true));
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });
});

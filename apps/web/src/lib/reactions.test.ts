import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Reactor } from '@klang/shared';
import { QueryClient } from '@tanstack/react-query';
import i18next, { type TFunction } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyReactor,
  reactionSentence,
  rollCount,
  reactorsKey,
  reactionBump,
  initialRollingCount,
  type ReactorsPage,
  type RollingCount,
} from './reactions.js';

/** The real Spanish (the source), with its plurals. */
let t: TFunction<'chat'>;
const list = (items: readonly string[]): string =>
  new Intl.ListFormat('es', { type: 'conjunction', style: 'long' }).format(items);

beforeAll(async () => {
  const chat = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'i18n', 'locales', 'es', 'chat.json'), 'utf8'),
  ) as Record<string, unknown>;
  const instance = i18next.createInstance();
  await instance.init({ lng: 'es', ns: ['chat'], defaultNS: 'chat', resources: { es: { chat } } });
  t = instance.getFixedT('es', 'chat');
});

describe('the tooltip sentence', () => {
  const sentence = (mine: boolean, names: string[], total: number, emoji = '👍') =>
    reactionSentence({ mine, names, total, emoji }, t, list);

  it('with one, two or three people it names them all', () => {
    expect(sentence(false, ['Ana'], 1)).toBe('Ana ha reaccionado con 👍');
    expect(sentence(false, ['Ana', 'Bea'], 2)).toBe('Ana y Bea han reaccionado con 👍');
    expect(sentence(false, ['Ana', 'Bea', 'Luis'], 3)).toBe(
      'Ana, Bea y Luis han reaccionado con 👍',
    );
  });

  it('with more, three names and the rest counted', () => {
    expect(sentence(false, ['Ana', 'Bea', 'Luis', 'Eva'], 39)).toBe(
      'Ana, Bea, Luis y 36 más han reaccionado con 👍',
    );
    expect(sentence(false, ['Ana', 'Bea', 'Luis', 'Eva'], 4)).toBe(
      'Ana, Bea, Luis y 1 más han reaccionado con 👍',
    );
  });

  it('if you have reacted, "You" goes first and leaves room for two', () => {
    expect(sentence(true, [], 1)).toBe('Has reaccionado con 👍');
    expect(sentence(true, ['Ana'], 2)).toBe('Tú y Ana habéis reaccionado con 👍');
    expect(sentence(true, ['Ana', 'Bea'], 3)).toBe('Tú, Ana y Bea habéis reaccionado con 👍');
    expect(sentence(true, ['Ana', 'Bea', 'Luis'], 40)).toBe(
      'Tú, Ana, Bea y 37 más habéis reaccionado con 👍',
    );
  });

  it('a server emoji is named by its name', () => {
    expect(sentence(false, ['Ana'], 1, 'fiesta:123')).toBe('Ana ha reaccionado con :fiesta:');
    expect(sentence(false, ['Ana'], 1, 'a:baile:456')).toBe('Ana ha reaccionado con :baile:');
  });

  it('with nobody to name yet, there is no sentence (the tooltip says it is loading)', () => {
    expect(sentence(false, [], 3)).toBeNull();
  });
});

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

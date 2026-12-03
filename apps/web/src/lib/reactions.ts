/**
 * Reactions on the client, beyond the count that travels with each message: who has
 * reacted (a chip's tooltip and "View reactions", docs/08), the tooltip's sentence and what
 * decides how a chip animates.
 *
 * Who has reacted is requested once per message and emoji (`GET …/reactions/:emoji`) and from
 * then on `MESSAGE_REACTION_ADD/REMOVE` keep it: hovering again doesn't ask again. No polling:
 * everything else arrives through the gateway.
 */
import {
  REACTORS_PAGE_SIZE,
  parseReactionEmoji,
  type GuildMember,
  type PublicUser,
  type Reactor,
  type Relationship,
} from '@klang/shared';
import { infiniteQueryOptions, useInfiniteQuery, type QueryClient } from '@tanstack/react-query';
import type { TFunction } from 'i18next';

import { api } from './api.js';
import type { PrivateChannel } from './gateway-store.js';

// --- Who has reacted ---

/**
 * A page of who has reacted. `next` is the cursor of the next page (the last id it
 * brought), and it isn't deduced from how many there are: the events put people in and take
 * them out of the pages already loaded, and a page that comes up short doesn't mean there
 * aren't more.
 */
export interface ReactorsPage {
  readonly users: readonly Reactor[];
  readonly next: string | null;
}

interface ReactorPages {
  readonly pages: readonly ReactorsPage[];
  readonly pageParams: readonly unknown[];
}

/** Separate from `messagesKey`: whatever is done with a channel's messages doesn't touch it. */
export function reactorsKey(channelId: string, messageId: string, emoji: string) {
  return ['reactions', channelId, messageId, emoji] as const;
}

export function reactorsQueryOptions(channelId: string, messageId: string, emoji: string) {
  return infiniteQueryOptions({
    queryKey: reactorsKey(channelId, messageId, emoji),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }): Promise<ReactorsPage> => {
      const params = new URLSearchParams({ limit: String(REACTORS_PAGE_SIZE) });
      if (pageParam !== null) params.set('after', pageParam);
      const users = await api.get<Reactor[]>(
        `/api/v1/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?${params.toString()}`,
      );
      return {
        users,
        next: users.length < REACTORS_PAGE_SIZE ? null : (users.at(-1)?.id ?? null),
      };
    },
    getNextPageParam: (last) => last.next ?? undefined,
    // Kept up to date by the events: requested once and it stays.
    staleTime: Infinity,
  });
}

/** Who has reacted with an emoji, 25 at a time when scrolling down. */
export function useReactors(channelId: string, messageId: string, emoji: string, enabled = true) {
  return useInfiniteQuery({
    ...reactorsQueryOptions(channelId, messageId, emoji),
    enabled,
  });
}

/**
 * Requests it when the pointer (or the focus) enters a chip, before its tooltip opens: with
 * the tooltips' delay, by the time it shows it's already there. If we already have it, it
 * requests nothing.
 */
export function prefetchReactors(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  emoji: string,
): void {
  // If it fails, the tooltip says so when it opens (and tries again).
  queryClient
    .infiniteQuery(reactorsQueryOptions(channelId, messageId, emoji))
    .catch(() => undefined);
}

const byId = (a: string, b: string): number => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * Whether two keys are the same reaction. A server emoji is recognized by its id: the key the
 * API stores carries its real name, which may not be the one that was painted when it was
 * added (docs/03, `MESSAGE_REACTION_ADD`).
 */
export function sameReaction(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a.includes(':') || !b.includes(':')) return false;
  const x = parseReactionEmoji(a);
  const y = parseReactionEmoji(b);
  return x?.kind === 'custom' && y?.kind === 'custom' && x.id === y.id;
}

const NOBODY: ReactorPages = {
  pages: [{ users: [], next: null }],
  pageParams: [null],
};

/**
 * Empties the lists of who has reacted to a message that we have: one emoji's
 * (`MESSAGE_REACTION_REMOVE_EMOJI`, also if it was requested with another name of the same
 * server emoji) or all of them (`null`, `MESSAGE_REACTION_REMOVE_ALL`). They're left empty and
 * not deleted: an open "View reactions" is looking at it, and deleting it would request it
 * again. It's idempotent, so the event's echo to whoever removed them changes nothing. One
 * being requested right then is emptied when it arrives, as in `applyReactor`.
 */
export function clearReactors(
  queryClient: QueryClient,
  removed: {
    readonly channelId: string;
    readonly messageId: string;
    readonly emoji: string | null;
  },
): void {
  const queries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['reactions', removed.channelId, removed.messageId] });
  for (const query of queries) {
    const emoji = query.queryKey[3];
    if (typeof emoji !== 'string') continue;
    if (removed.emoji !== null && !sameReaction(emoji, removed.emoji)) continue;
    const empty = (): void => {
      if (queryClient.getQueryData(query.queryKey) === undefined) return;
      queryClient.setQueryData<ReactorPages>(query.queryKey, NOBODY);
    };
    if (query.state.fetchStatus === 'fetching') {
      void query.promise?.then(empty, () => undefined);
    } else {
      empty();
    }
  }
}

/**
 * Brings what the gateway says into the list of who has reacted, if we have that list.
 * Removing is taking them out from wherever they are. Adding is putting them in their place
 * by id, if it falls within what's already loaded (what comes after will arrive when
 * scrolling down); if we don't know who it is (`persona` null), the list is marked stale and
 * requested again when looked at. Both are idempotent: the echo of your own reaction doesn't
 * repeat it.
 *
 * If the list is being requested right then (it's requested when the pointer enters the
 * chip, and it's usually clicked right away), what arrives may be from before this reaction:
 * the change is applied when it arrives.
 */
export function applyReactor(
  queryClient: QueryClient,
  change: {
    readonly channelId: string;
    readonly messageId: string;
    readonly emoji: string;
    readonly userId: string;
    readonly added: boolean;
    readonly user: Reactor | null;
  },
): void {
  const key = reactorsKey(change.channelId, change.messageId, change.emoji);
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true });
  if (query?.state.fetchStatus === 'fetching') {
    // It's applied again on top of what arrives, which is idempotent. Invalidating it isn't
    // enough: a query nobody is watching (the prefetch) that hasn't brought anything yet isn't
    // requested again, and the old response was taken as good.
    void query.promise?.then(
      () => {
        applyReactor(queryClient, change);
      },
      () => undefined,
    );
    return;
  }
  const current = queryClient.getQueryData<ReactorPages>(key);
  if (!current) return;
  const present = current.pages.some((page) => page.users.some((p) => p.id === change.userId));

  if (!change.added) {
    if (!present) return;
    queryClient.setQueryData<ReactorPages>(key, {
      ...current,
      pages: current.pages.map((page): ReactorsPage => ({
        ...page,
        users: page.users.filter((p) => p.id !== change.userId),
      })),
    });
    return;
  }

  if (present) return;
  if (!change.user) {
    void queryClient.invalidateQueries({ queryKey: key });
    return;
  }
  const user = change.user;
  // The first page whose range contains them: up to its cursor, or the last one if there are no more.
  const target = current.pages.findIndex(
    (page) => page.next === null || byId(user.id, page.next) <= 0,
  );
  if (target === -1) return;
  queryClient.setQueryData<ReactorPages>(key, {
    ...current,
    pages: current.pages.map((page, index): ReactorsPage =>
      index === target
        ? { ...page, users: [...page.users, user].sort((a, b) => byId(a.id, b.id)) }
        : page,
    ),
  });
}

/** What is known about someone without asking: you, the loaded members, the conversation, your friends. */
export function knownReactor(
  state: {
    readonly user: PublicUser | null;
    readonly members: Readonly<Record<string, Readonly<Record<string, GuildMember>>>>;
    readonly privateChannels: readonly PrivateChannel[];
    readonly relationships: readonly Relationship[];
  },
  where: { readonly guildId: string; readonly channelId: string },
  userId: string,
): Reactor | null {
  const member = state.members[where.guildId]?.[userId];
  if (member) return { ...member.user, nickname: member.nickname };
  if (state.user?.id === userId) return { ...state.user, nickname: null };
  const inConversation = state.privateChannels
    .find((channel) => channel.channelId === where.channelId)
    ?.recipients.find((recipient) => recipient.id === userId);
  if (inConversation) return { ...inConversation, nickname: null };
  const friend = state.relationships.find((r) => r.user.id === userId)?.user;
  return friend ? { ...friend, nickname: null } : null;
}

// --- The tooltip's sentence ---

/** How a reaction is named in a sentence: the emoji, or `:name:` if it's a server one. */
export function reactionName(emoji: string): string {
  const parsed = parseReactionEmoji(emoji);
  return parsed?.kind === 'custom' ? `:${parsed.name}:` : emoji;
}

/**
 * "Ana, Bea and Luis reacted with 👍", "You, Ana and 36 others reacted with
 * :fiesta:" (docs/08): three names at most, you first if you've reacted (and then two more),
 * and the rest counted. `nombres` are the others, without you, in the list's order. Null if
 * there's nobody to name yet (the list hasn't arrived): the tooltip shows it's loading.
 */
export function reactionSentence(
  input: {
    readonly mine: boolean;
    readonly names: readonly string[];
    readonly total: number;
    readonly emoji: string;
  },
  t: TFunction<'chat'>,
  list: (items: readonly string[]) => string,
): string | null {
  const visible = input.names.slice(0, input.mine ? 2 : 3);
  if (!input.mine && visible.length === 0) return null;
  const named = visible.length + (input.mine ? 1 : 0);
  const rest = Math.max(0, input.total - named);
  const parts = [
    ...(input.mine ? [t('message.reaction.who.you')] : []),
    ...visible,
    ...(rest > 0 ? [t('message.reaction.who.more', { count: rest })] : []),
  ];
  // `names` and `emoji` are the i18n interpolation variables.
  const values = { names: list(parts), emoji: reactionName(input.emoji) };
  return input.mine
    ? t('message.reaction.who.withYou', { ...values, count: parts.length })
    : t('message.reaction.who.people', { ...values, count: parts.length });
}

// --- How a chip animates ---

/**
 * A chip's number and how it got there. `anterior` is the one leaving, `direccion` which way
 * it rolls, and `vuelta` changes on each change so the animation starts again. On mount
 * there's nothing to roll: a chip painted when scrolling down the channel doesn't move.
 */
export interface RollingCount {
  readonly value: number;
  readonly previous: number | null;
  readonly direction: 'up' | 'down' | null;
  readonly turn: number;
}

export function initialRollingCount(value: number): RollingCount {
  return { value, previous: null, direction: null, turn: 0 };
}

/** The wheel with the new value; the same one if it hasn't changed (and so it doesn't repaint). */
export function rollCount(wheel: RollingCount, value: number): RollingCount {
  if (value === wheel.value) return wheel;
  return {
    value,
    previous: wheel.value,
    direction: value > wheel.value ? 'up' : 'down',
    turn: wheel.turn + 1,
  };
}

/**
 * A chip's bump when it changes: `tuya` if you just added it, `otro` if someone else joined
 * in, and none if someone removes it (the number going down already says it).
 */
export function reactionBump(
  before: { readonly count: number; readonly me: boolean },
  now: { readonly count: number; readonly me: boolean },
): 'mine' | 'other' | null {
  if (now.me && !before.me) return 'mine';
  if (now.count > before.count && now.me === before.me) return 'other';
  return null;
}

/**
 * The chips that have just truly appeared (a new reaction, through the gateway or because you
 * just added it), by message and emoji, with when. A chip enters with its jump only if it
 * mounts at that moment: the one that mounts because the row comes on screen when scrolling,
 * when changing channel or when loading older messages, isn't here (or was a while ago).
 */
const recent = new Map<string, number>();
const ENTRY_WINDOW_MS = 1_000;

export function markNewReaction(messageId: string, emoji: string, now = Date.now()): void {
  for (const [key, when] of recent) {
    if (now - when > ENTRY_WINDOW_MS) recent.delete(key);
  }
  recent.set(`${messageId} ${emoji}`, now);
}

export function isNewReaction(messageId: string, emoji: string, now = Date.now()): boolean {
  const when = recent.get(`${messageId} ${emoji}`);
  return when !== undefined && now - when <= ENTRY_WINDOW_MS;
}

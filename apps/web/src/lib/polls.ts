/**
 * Polls on the client (docs/02 and docs/03, polls).
 *
 * The poll lives inside its message, in the channel's message cache: what arrives through
 * the gateway (a vote, the close) is applied there, without requesting anything. The events
 * bring the whole results with their `version`, so only one newer than what we have is
 * applied: two votes arriving out of order or a repeated one don't throw anything off.
 *
 * Voting is painted instantly (perceived performance): yours is marked and the
 * count is adjusted by hand, without touching the `version`; the event coming back makes it
 * exact.
 */
import type { PollEndPayload, PollVoteUpdatePayload } from '@klang/protocol';
import {
  POLL_VOTERS_PAGE_SIZE,
  type Poll,
  type Message,
  type PublicUser,
  type PollResult,
} from '@klang/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import { api } from './api.js';
import { messagesKey, updateMessagePages } from './messages.js';

interface MessagePages {
  readonly pages: Message[][];
  readonly pageParams: unknown[];
}

/** Changes a message's poll in its channel's cache, if it's loaded and has one. */
function changePoll(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  change: (poll: Poll) => Poll,
): void {
  updateMessagePages(queryClient, channelId, (cache) => {
    if (!cache) return cache;
    const pages = cache.pages.map((page) => {
      const index = page.findIndex((message) => message.id === messageId);
      const message = page[index];
      if (!message?.poll) return page;
      const updated = change(message.poll);
      if (updated === message.poll) return page;
      return page.with(index, { ...message, poll: updated });
    });
    // Without changes, the same cache: nobody repaints.
    return pages.every((page, i) => page === cache.pages[i]) ? cache : { ...cache, pages };
  });
}

/** A message's poll as it is in the cache. */
function cachedPoll(queryClient: QueryClient, channelId: string, messageId: string): Poll | null {
  const cache = queryClient.getQueryData<MessagePages>(messagesKey(channelId));
  for (const page of cache?.pages ?? []) {
    const message = page.find((m) => m.id === messageId);
    if (message) return message.poll ?? null;
  }
  return null;
}

/**
 * A vote arriving through the gateway (`MESSAGE_POLL_VOTE_UPDATE`). If it's newer than what
 * we have, its results; if it's the viewer's, theirs too.
 */
export function applyPollVote(
  queryClient: QueryClient,
  vote: PollVoteUpdatePayload,
  myId: string | undefined,
): void {
  changePoll(queryClient, vote.channelId, vote.messageId, (poll) =>
    vote.version <= poll.version
      ? poll
      : {
          ...poll,
          results: vote.results,
          voters: vote.voters,
          version: vote.version,
          me: vote.userId === myId ? [...vote.answerIds].sort((a, b) => a - b) : poll.me,
        },
  );
}

/** A poll's close (`MESSAGE_POLL_END`): when, and its final results. */
export function applyPollEnd(queryClient: QueryClient, end: PollEndPayload): void {
  changePoll(queryClient, end.channelId, end.messageId, (poll) =>
    end.version < poll.version && poll.endedAt !== null
      ? poll
      : {
          ...poll,
          endedAt: end.endedAt,
          results: end.results,
          voters: end.voters,
          version: Math.max(poll.version, end.version),
        },
  );
}

/**
 * What is seen when voting before anyone answers: yours marked and the count adjusted
 * (removes what you had, adds the new one). Pure, so it can be tested.
 */
export function optimisticVote(poll: Poll, answerIds: readonly number[]): Poll {
  const before = new Set(poll.me);
  const now = new Set(answerIds);
  const counts = new Map(poll.results.map((r) => [r.answerId, r.count]));
  for (const id of before) if (!now.has(id)) counts.set(id, (counts.get(id) ?? 0) - 1);
  for (const id of now) if (!before.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  const results: PollResult[] = [...counts]
    .filter(([, count]) => count > 0)
    .map(([answerId, count]) => ({ answerId, count }))
    .sort((a, b) => a.answerId - b.answerId);
  const voters =
    poll.voters +
    (before.size === 0 && now.size > 0 ? 1 : 0) -
    (before.size > 0 && now.size === 0 ? 1 : 0);
  return {
    ...poll,
    results,
    voters: Math.max(0, voters),
    me: [...now].sort((a, b) => a - b),
  };
}

/** Vote, change the vote or remove it (empty `answerIds`). */
export function useVote(channelId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, answerIds }: { messageId: string; answerIds: number[] }) =>
      api.put(`/api/v1/channels/${channelId}/polls/${messageId}/answers/@me`, { answerIds }),
    onMutate: ({ messageId, answerIds }) => {
      const before = cachedPoll(queryClient, channelId, messageId);
      if (before) {
        changePoll(queryClient, channelId, messageId, (poll) => optimisticVote(poll, answerIds));
      }
      return { before };
    },
    // If it doesn't go through: yours goes back to how it was. The count, only if nothing new
    // arrived meanwhile (what arrives through the gateway never includes a vote that didn't
    // go through).
    onError: (_error, { messageId }, context) => {
      const before = context?.before;
      if (!before) return;
      changePoll(queryClient, channelId, messageId, (poll) =>
        poll.version === before.version ? before : { ...poll, me: before.me },
      );
    },
  });
}

/** Close the poll early: only whoever created it. The close arrives through the gateway. */
export function useEndPoll(channelId: string) {
  return useMutation({
    mutationFn: (messageId: string) =>
      api.post(`/api/v1/channels/${channelId}/polls/${messageId}/expire`),
  });
}

export function pollVotersKey(channelId: string, messageId: string, answerId: number) {
  return ['channels', channelId, 'polls', messageId, 'answers', answerId] as const;
}

/**
 * Who has voted for an answer, 100 at a time when scrolling down. It's requested again when a
 * vote of that poll arrives while it's being looked at (`invalidatePollVoters`), not by polling.
 */
export function usePollVoters(channelId: string, messageId: string, answerId: number | null) {
  return useInfiniteQuery({
    queryKey: pollVotersKey(channelId, messageId, answerId ?? 0),
    enabled: answerId !== null,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(POLL_VOTERS_PAGE_SIZE) });
      if (pageParam !== null) params.set('after', pageParam);
      const { users } = await api.get<{ users: PublicUser[] }>(
        `/api/v1/channels/${channelId}/polls/${messageId}/answers/${String(answerId)}?${params.toString()}`,
      );
      return users;
    },
    getNextPageParam: (last) => (last.length < POLL_VOTERS_PAGE_SIZE ? undefined : last.at(-1)?.id),
    staleTime: Infinity,
  });
}

/** A new vote in that poll: the list of who has voted, if it's open, is rebuilt. */
export function invalidatePollVoters(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
) {
  void queryClient.invalidateQueries({ queryKey: ['channels', channelId, 'polls', messageId] });
}

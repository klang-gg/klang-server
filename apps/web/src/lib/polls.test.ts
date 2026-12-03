import type { PollVoteUpdatePayload } from '@klang/protocol';
import type { Poll, Message } from '@klang/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { messagesKey } from './messages.js';
import { applyPollEnd, applyPollVote, optimisticVote } from './polls.js';

/**
 * What arrives through the gateway for a poll (docs/03, polls): the results come whole
 * with their version, so the arrival order and repeated ones don't throw anything off.
 */
const CHANNEL = '10';
const MESSAGE = '20';
const ME = '1';

const base: Poll = {
  question: '¿Vamos?',
  answers: [
    { id: 1, text: 'Sí', emoji: null },
    { id: 2, text: 'No', emoji: null },
  ],
  allowMultiselect: false,
  expiresAt: '2026-10-13T12:00:00.000Z',
  endedAt: null,
  results: [],
  voters: 0,
  me: [],
  version: 0,
};

function withPoll(poll: Poll = base): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(messagesKey(CHANNEL), {
    pages: [[{ id: MESSAGE, channelId: CHANNEL, poll } as unknown as Message]],
    pageParams: [null],
  });
  return queryClient;
}

function pollOf(queryClient: QueryClient): Poll | null | undefined {
  return queryClient.getQueryData<{ pages: Message[][] }>(messagesKey(CHANNEL))?.pages[0]?.[0]
    ?.poll;
}

const vote = (change: Partial<PollVoteUpdatePayload>): PollVoteUpdatePayload => ({
  guildId: '5',
  channelId: CHANNEL,
  messageId: MESSAGE,
  userId: '2',
  answerIds: [1],
  results: [{ answerId: 1, count: 1 }],
  voters: 1,
  version: 1,
  ...change,
});

describe('applyPollVote', () => {
  it('sets the event results and, if it is mine, my own', () => {
    const queryClient = withPoll();
    applyPollVote(queryClient, vote({}), ME);
    expect(pollOf(queryClient)).toMatchObject({ results: [{ answerId: 1, count: 1 }], me: [] });

    applyPollVote(
      queryClient,
      vote({
        userId: ME,
        answerIds: [2],
        results: [
          { answerId: 1, count: 1 },
          { answerId: 2, count: 1 },
        ],
        voters: 2,
        version: 2,
      }),
      ME,
    );
    expect(pollOf(queryClient)).toMatchObject({ voters: 2, me: [2], version: 2 });
  });

  it('an older one arriving late, or a repeated one, changes nothing', () => {
    const queryClient = withPoll();
    const newer = vote({ version: 3, results: [{ answerId: 2, count: 3 }], voters: 3 });
    applyPollVote(queryClient, newer, ME);
    applyPollVote(queryClient, vote({ version: 2, userId: ME, answerIds: [1] }), ME);
    applyPollVote(queryClient, newer, ME);
    expect(pollOf(queryClient)).toMatchObject({
      results: [{ answerId: 2, count: 3 }],
      voters: 3,
      me: [],
      version: 3,
    });
  });

  it('without the poll loaded, does nothing', () => {
    const queryClient = new QueryClient();
    applyPollVote(queryClient, vote({}), ME);
    expect(queryClient.getQueryData(messagesKey(CHANNEL))).toBeUndefined();
  });
});

describe('applyPollEnd', () => {
  it('closes it with its final results and keeps mine', () => {
    const queryClient = withPoll({ ...base, me: [1], version: 4 });
    applyPollEnd(queryClient, {
      guildId: '5',
      channelId: CHANNEL,
      messageId: MESSAGE,
      endedAt: '2026-10-13T11:00:00.000Z',
      results: [{ answerId: 1, count: 2 }],
      voters: 2,
      version: 5,
    });
    expect(pollOf(queryClient)).toMatchObject({
      endedAt: '2026-10-13T11:00:00.000Z',
      results: [{ answerId: 1, count: 2 }],
      me: [1],
      version: 5,
    });
  });
});

describe('votoProvisional (what is painted before anyone answers)', () => {
  const withVotes: Poll = {
    ...base,
    results: [
      { answerId: 1, count: 2 },
      { answerId: 2, count: 1 },
    ],
    voters: 3,
  };

  it('voting adds to the answer and to the voters', () => {
    expect(optimisticVote(withVotes, [2])).toMatchObject({
      results: [
        { answerId: 1, count: 2 },
        { answerId: 2, count: 2 },
      ],
      voters: 4,
      me: [2],
      version: 0,
    });
  });

  it('changing moves the vote; removing it subtracts it', () => {
    const voted = { ...withVotes, me: [1] };
    expect(optimisticVote(voted, [2])).toMatchObject({
      results: [
        { answerId: 1, count: 1 },
        { answerId: 2, count: 2 },
      ],
      voters: 3,
      me: [2],
    });
    expect(optimisticVote(voted, [])).toMatchObject({
      results: [
        { answerId: 1, count: 1 },
        { answerId: 2, count: 1 },
      ],
      voters: 2,
      me: [],
    });
  });
});

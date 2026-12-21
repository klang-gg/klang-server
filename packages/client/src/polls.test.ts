import type { PollVoteUpdatePayload } from '@klang/protocol';
import type { Poll, Message } from '@klang/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { messagesKey } from './messages.js';
import {
  applyPollEnd,
  applyPollVote,
  canEndPoll,
  chooseAnswer,
  optimisticVote,
  pollFromDraft,
  pollMode,
  pollTickDelay,
  pollTimeLeft,
  questionCharactersLeft,
} from './polls.js';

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

describe('the card’s rules', () => {
  const MINUTE = 60_000;
  const now = Date.parse(base.expiresAt) - 3 * 60 * MINUTE - 30_000;

  it('says the largest whole unit left', () => {
    expect(pollTimeLeft(3 * 24 * 60 * MINUTE + 5)).toEqual({ key: 'poll.daysLeft', count: 3 });
    expect(pollTimeLeft(25 * 60 * MINUTE)).toEqual({ key: 'poll.daysLeft', count: 1 });
    expect(pollTimeLeft(150 * MINUTE)).toEqual({ key: 'poll.hoursLeft', count: 2 });
    expect(pollTimeLeft(59 * MINUTE + 59_000)).toEqual({ key: 'poll.minutesLeft', count: 59 });
    expect(pollTimeLeft(59_000)).toEqual({ key: 'poll.lessThanAMinuteLeft' });
  });

  it('repaints when the minutes go down, and never once it’s closed or expired', () => {
    // 3 h 0 min 30 s left: in 30 s it reads one minute less.
    expect(pollTickDelay(base.expiresAt, now, true)).toBe(30_050);
    expect(pollTickDelay(base.expiresAt, Date.parse(base.expiresAt) - 2 * MINUTE, true)).toBe(
      MINUTE + 50,
    );
    expect(pollTickDelay(base.expiresAt, now, false)).toBeNull();
    expect(pollTickDelay(base.expiresAt, Date.parse(base.expiresAt) + 1, true)).toBeNull();
  });

  it('votes until you have, then shows the results; changing the vote votes again', () => {
    const open = { closed: false, alreadyVoted: false, choosing: false, peeking: false };
    expect(pollMode(open)).toBe('voting');
    expect(pollMode({ ...open, peeking: true })).toBe('results');
    expect(pollMode({ ...open, alreadyVoted: true })).toBe('results');
    expect(pollMode({ ...open, alreadyVoted: true, choosing: true })).toBe('voting');
    expect(pollMode({ ...open, closed: true, choosing: true })).toBe('results');
  });

  it('chooses one, or toggles several', () => {
    expect(chooseAnswer([1], 2, false)).toEqual([2]);
    expect(chooseAnswer(null, 2, true)).toEqual([2]);
    expect(chooseAnswer([1, 2], 2, true)).toEqual([1]);
    expect(chooseAnswer([1], 3, true)).toEqual([1, 3]);
  });

  it('lets only its author end it, while it’s open and confirmed', () => {
    const message = { id: MESSAGE, channelId: CHANNEL, poll: base } as unknown as Message;
    expect(canEndPoll(message, true, now)).toBe(true);
    expect(canEndPoll(message, false, now)).toBe(false);
    expect(canEndPoll(message, true, Date.parse(base.expiresAt))).toBe(false);
    expect(canEndPoll({ ...message, poll: { ...base, endedAt: base.expiresAt } }, true, now)).toBe(
      false,
    );
    expect(canEndPoll({ ...message, id: 'pending:1' }, true, now)).toBe(false);
    expect(canEndPoll({ ...message, poll: null }, true, now)).toBe(false);
  });
});

describe('creating one', () => {
  const draft = {
    question: '  Pizza?  ',
    answers: [
      { text: ' Yes ', emoji: '🍕' },
      { text: '', emoji: '🙃' },
      { text: 'No', emoji: null },
    ],
    duration: 24 as const,
    multiple: true,
  };

  it('sends the question and the written answers, trimmed, with their emoji', () => {
    expect(pollFromDraft(draft)).toEqual({
      question: 'Pizza?',
      answers: [{ text: 'Yes', emoji: '🍕' }, { text: 'No' }],
      allowMultiselect: true,
      duration: 24,
    });
  });

  it('needs the question and two answers written', () => {
    expect(pollFromDraft({ ...draft, question: '   ' })).toBeNull();
    expect(pollFromDraft({ ...draft, answers: draft.answers.slice(0, 2) })).toBeNull();
  });

  it('counts the question’s characters only near its limit', () => {
    expect(questionCharactersLeft('a'.repeat(250))).toBeNull();
    expect(questionCharactersLeft('a'.repeat(251))).toBe(49);
  });
});

import { describe, expect, it } from 'vitest';

import {
  createPollSchema,
  pollEndPercentage,
  pollEndSummary,
  pollEndSummarySchema,
  isPollClosed,
  winningAnswers,
  voteRejection,
  votePercentage,
  votePollSchema,
  voteCount,
} from './polls.js';

const pollAnswers = [
  { id: 1, text: 'Sí', emoji: null },
  { id: 2, text: 'No', emoji: '👎' },
  { id: 3, text: 'Ya veremos', emoji: null },
];

describe('creating a poll', () => {
  const valid = {
    question: '¿Vamos?',
    answers: [{ text: 'Sí' }, { text: 'No', emoji: '👎' }],
    duration: 24,
  };

  it('accepts what Discord does and sets "one answer" if not said', () => {
    const parsed = createPollSchema.parse(valid);
    expect(parsed.allowMultiselect).toBe(false);
    expect(createPollSchema.safeParse({ ...valid, duration: 168 }).success).toBe(true);
    expect(
      createPollSchema.safeParse({
        ...valid,
        answers: [{ text: 'a', emoji: 'gato:123' }, { text: 'b' }],
      }).success,
    ).toBe(true);
  });

  it('trims spaces and allows no empty, long or multi-line texts', () => {
    expect(createPollSchema.parse({ ...valid, question: '  ¿Vamos?  ' }).question).toBe('¿Vamos?');
    for (const question of ['', '   ', 'a'.repeat(301), 'una\nlínea más']) {
      expect(createPollSchema.safeParse({ ...valid, question }).success, question).toBe(false);
    }
    expect(
      createPollSchema.safeParse({
        ...valid,
        answers: [{ text: 'a'.repeat(56) }, { text: 'b' }],
      }).success,
    ).toBe(false);
  });

  it('2 to 10 answers, with a real emoji and a duration from the list', () => {
    const one = { text: 'x' };
    expect(createPollSchema.safeParse({ ...valid, answers: [one] }).success).toBe(false);
    expect(
      createPollSchema.safeParse({ ...valid, answers: Array.from({ length: 10 }, () => one) })
        .success,
    ).toBe(true);
    expect(
      createPollSchema.safeParse({ ...valid, answers: Array.from({ length: 11 }, () => one) })
        .success,
    ).toBe(false);
    expect(
      createPollSchema.safeParse({ ...valid, answers: [{ text: 'a', emoji: 'hola' }, one] })
        .success,
    ).toBe(false);
    for (const duration of [0, 2, 5, 12, 48, 169, 1.5]) {
      expect(createPollSchema.safeParse({ ...valid, duration }).success, String(duration)).toBe(
        false,
      );
    }
  });

  it('is a closed object: an extra key does not pass', () => {
    expect(createPollSchema.safeParse({ ...valid, anonima: true }).success).toBe(false);
  });
});

describe('voting', () => {
  it('ids from 1 to 10, no repeats; empty means removing the vote', () => {
    expect(votePollSchema.safeParse({ answerIds: [] }).success).toBe(true);
    expect(votePollSchema.safeParse({ answerIds: [1, 3] }).success).toBe(true);
    expect(votePollSchema.safeParse({ answerIds: [1, 1] }).success).toBe(false);
    expect(votePollSchema.safeParse({ answerIds: [0] }).success).toBe(false);
    expect(votePollSchema.safeParse({ answerIds: [11] }).success).toBe(false);
  });

  it('only answers of the poll, and one if it does not allow several', () => {
    const one = { answers: pollAnswers, allowMultiselect: false };
    expect(voteRejection(one, [2])).toBeNull();
    expect(voteRejection(one, [])).toBeNull();
    expect(voteRejection(one, [1, 2])).not.toBeNull();
    expect(voteRejection(one, [4])).not.toBeNull();
    expect(voteRejection({ ...one, allowMultiselect: true }, [1, 2, 3])).toBeNull();
  });
});

describe('results', () => {
  const poll = {
    results: [
      { answerId: 1, count: 3 },
      { answerId: 3, count: 1 },
    ],
    voters: 4,
  };

  it('votes and percentage over whoever voted', () => {
    expect(voteCount(poll, 1)).toBe(3);
    expect(voteCount(poll, 2)).toBe(0);
    expect(votePercentage(poll, 1)).toBe(75);
    expect(votePercentage(poll, 2)).toBe(0);
    expect(votePercentage({ results: [], voters: 0 }, 1)).toBe(0);
    // With several answers they can add up to more than 100 together, never a single one.
    expect(votePercentage({ results: [{ answerId: 1, count: 2 }], voters: 2 }, 1)).toBe(100);
  });

  it('the one with most wins; on a tie, all; without votes, none', () => {
    expect([...winningAnswers(poll)]).toEqual([1]);
    expect(
      [
        ...winningAnswers({
          results: [
            { answerId: 1, count: 2 },
            { answerId: 2, count: 2 },
            { answerId: 3, count: 1 },
          ],
        }),
      ].sort(),
    ).toEqual([1, 2]);
    expect(winningAnswers({ results: [] }).size).toBe(0);
  });

  it('closed if it has a closing date or has already expired', () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    expect(isPollClosed({ endedAt: null, expiresAt: '2026-10-12T13:00:00Z' }, now)).toBe(false);
    expect(isPollClosed({ endedAt: null, expiresAt: '2026-10-12T12:00:00Z' }, now)).toBe(true);
    expect(
      isPollClosed({ endedAt: '2026-10-12T11:00:00Z', expiresAt: '2026-10-12T13:00:00Z' }, now),
    ).toBe(true);
  });
});

describe('the summary of a poll that ended (the poll_result notice)', () => {
  const ended = (results: { answerId: number; count: number }[], voters: number) =>
    pollEndSummary('123', { question: '¿Qué cenamos?', answers: pollAnswers, results, voters });

  it('keeps the question, the winner with its emoji, its votes and who voted', () => {
    const summary = ended(
      [
        { answerId: 1, count: 1 },
        { answerId: 2, count: 3 },
      ],
      4,
    );
    expect(summary).toEqual({
      pollMessageId: '123',
      question: '¿Qué cenamos?',
      winners: [{ id: 2, text: 'No', emoji: '👎' }],
      winnerVotes: 3,
      voters: 4,
    });
    expect(pollEndSummarySchema.parse(summary)).toEqual(summary);
    expect(pollEndPercentage(summary)).toBe(75);
  });

  it('on a tie, every tied answer, in the order of the answers', () => {
    const summary = ended(
      [
        { answerId: 3, count: 2 },
        { answerId: 1, count: 2 },
        { answerId: 2, count: 1 },
      ],
      4,
    );
    expect(summary.winners.map((answer) => answer.id)).toEqual([1, 3]);
    expect(summary.winnerVotes).toBe(2);
    expect(pollEndPercentage(summary)).toBe(50);
  });

  it('without votes, no winner and 0 %', () => {
    const summary = ended([], 0);
    expect(summary.winners).toEqual([]);
    expect(summary.winnerVotes).toBe(0);
    expect(summary.voters).toBe(0);
    expect(pollEndPercentage(summary)).toBe(0);
  });

  it('with several answers per person, the percentage is over people, never above 100', () => {
    expect(pollEndPercentage({ winnerVotes: 2, voters: 2 })).toBe(100);
    expect(pollEndPercentage({ winnerVotes: 2, voters: 3 })).toBe(67);
  });
});

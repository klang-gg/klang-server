/**
 * Polls (docs/02, polls): the shape that travels, what's validated when creating and
 * voting, and who wins. The same in the API and in the web.
 *
 * A poll hangs from a message: it goes in `Message.poll` and goes out through the send
 * message route, with one more field. The limits are Discord's.
 */
import { z } from 'zod';

import { parseReactionEmoji } from './emojis.js';

/** The durations that can be chosen, in hours: 1 h, 4 h, 8 h, 24 h, 3 days and 1 week. */
export const POLL_DURATIONS = [1, 4, 8, 24, 72, 168] as const;
export type PollDuration = (typeof POLL_DURATIONS)[number];
/** The one selected when creating one, like in Discord. */
export const DEFAULT_POLL_DURATION: PollDuration = 24;

export const POLL_QUESTION_MAX_LENGTH = 300;
export const POLL_ANSWER_MAX_LENGTH = 55;
export const POLL_MIN_ANSWERS = 2;
export const POLL_MAX_ANSWERS = 10;
/** How many people each page of "who voted this answer" brings. */
export const POLL_VOTERS_PAGE_SIZE = 100;

/** A line of text: no line breaks or control characters (it's painted as text). */
const NO_CONTROL = /^[^\p{Cc}]*$/u;

const singleLineText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(NO_CONTROL, { message: 'That text has characters that can’t be displayed.' });

/**
 * An answer's emoji: a Unicode one, or a server one as in reactions (`name:id` or
 * `a:name:id`). The API decides whether the server one can be used.
 */
export const pollAnswerEmojiSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((text) => parseReactionEmoji(text) !== null, {
    message: 'An answer’s emoji is a single emoji.',
  });

const answerIdSchema = z.number().int().min(1).max(POLL_MAX_ANSWERS);

export const pollAnswerSchema = z.object({
  /** From 1 to 10, in order. It's what gets voted. */
  id: answerIdSchema,
  text: z.string(),
  emoji: z.string().nullable(),
});

export const pollResultSchema = z.object({
  answerId: answerIdSchema,
  /** Votes for that answer. Only the ones with some show up. */
  count: z.number().int().positive(),
});

/**
 * What a `poll_result` message keeps of the poll that ended (migration 0070, docs/02, polls):
 * enough to paint it on its own, even after the poll's message is deleted.
 */
export const pollEndSummarySchema = z.object({
  /** The poll's message, to jump to it (also the notice's `replyToId`). */
  pollMessageId: z.string(),
  question: z.string(),
  /** The answer with the most votes; all of them on a tie; empty if nobody voted. */
  winners: z.array(pollAnswerSchema),
  /** The votes each winner got (0 if nobody voted). */
  winnerVotes: z.number().int().min(0),
  /** How many people voted (with several answers, a person counts once). */
  voters: z.number().int().min(0),
});

export const pollSchema = z.object({
  question: z.string(),
  answers: z.array(pollAnswerSchema),
  allowMultiselect: z.boolean(),
  /** When it closes on its own. */
  expiresAt: z.string(),
  /** When it closed (on expiring, or earlier if its creator closed it). Null: open. */
  endedAt: z.string().nullable(),
  results: z.array(pollResultSchema),
  /** How many people voted (with several answers, a person counts once). */
  voters: z.number().int().min(0),
  /** What the viewer voted: the ids of their answers, or empty. */
  me: z.array(answerIdSchema),
  /**
   * It goes up with every vote and with the closing (docs/02). The client keeps the one
   * with the highest: two simultaneous votes can reach it in any order.
   */
  version: z.number().int().min(0),
});

/** What's sent when creating one: in `poll` of `POST /channels/:id/messages`. */
export const createPollSchema = z.strictObject({
  question: singleLineText(POLL_QUESTION_MAX_LENGTH),
  answers: z
    .array(
      z.strictObject({
        text: singleLineText(POLL_ANSWER_MAX_LENGTH),
        emoji: pollAnswerEmojiSchema.nullable().optional(),
      }),
    )
    .min(POLL_MIN_ANSWERS)
    .max(POLL_MAX_ANSWERS),
  allowMultiselect: z.boolean().default(false),
  /** In hours, one of `POLL_DURATIONS`. */
  duration: z
    .number()
    .int()
    .refine((hours) => (POLL_DURATIONS as readonly number[]).includes(hours), {
      message: 'A poll lasts 1, 4, 8, 24, 72 or 168 hours.',
    }),
});

/** Voting: the whole list of what's voted. Empty, removing the vote. */
export const votePollSchema = z.strictObject({
  answerIds: z
    .array(answerIdSchema)
    .max(POLL_MAX_ANSWERS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Each answer can only be voted once.',
    }),
});

/** The page of who voted an answer: by id, with a cursor. */
export const listPollVotersSchema = z.object({
  after: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(POLL_VOTERS_PAGE_SIZE).default(POLL_VOTERS_PAGE_SIZE),
});

export type Poll = z.infer<typeof pollSchema>;
export type PollAnswer = z.infer<typeof pollAnswerSchema>;
export type PollResult = z.infer<typeof pollResultSchema>;
export type PollEndSummary = z.infer<typeof pollEndSummarySchema>;
export type CreatePoll = z.infer<typeof createPollSchema>;

/** How many votes an answer has. */
export function voteCount(poll: Pick<Poll, 'results'>, answerId: number): number {
  return poll.results.find((result) => result.answerId === answerId)?.count ?? 0;
}

/** Whether it no longer takes votes: closed, or expired even if the closing hasn't arrived yet. */
export function isPollClosed(poll: Pick<Poll, 'endedAt' | 'expiresAt'>, now: number): boolean {
  return poll.endedAt !== null || Date.parse(poll.expiresAt) <= now;
}

/**
 * The winners: the answers with the most votes (if they tie, all of them). Without any vote,
 * none. It only makes sense with the poll closed; while open, it's "the one in the lead".
 */
export function winningAnswers(poll: Pick<Poll, 'results'>): Set<number> {
  const highest = Math.max(0, ...poll.results.map((result) => result.count));
  if (highest === 0) return new Set();
  return new Set(
    poll.results.filter((result) => result.count === highest).map((result) => result.answerId),
  );
}

/** An answer's percentage over whoever voted, rounded, from 0 to 100. */
export function votePercentage(poll: Pick<Poll, 'results' | 'voters'>, answerId: number) {
  if (poll.voters === 0) return 0;
  return Math.min(100, Math.round((voteCount(poll, answerId) / poll.voters) * 100));
}

/**
 * What the `poll_result` notice keeps of a poll that has just ended (docs/02, polls): its
 * question, the winners in the order of the answers (all of them on a tie, none without
 * votes), the votes each winner got and how many people voted. The API builds it with the
 * final count, in the same transaction that closes the poll.
 */
export function pollEndSummary(
  pollMessageId: string,
  poll: Pick<Poll, 'question' | 'answers' | 'results' | 'voters'>,
): PollEndSummary {
  const winners = winningAnswers(poll);
  const chosen = poll.answers.filter((answer) => winners.has(answer.id));
  return {
    pollMessageId,
    question: poll.question,
    winners: chosen,
    winnerVotes: chosen.length === 0 ? 0 : voteCount(poll, chosen[0]?.id ?? 0),
    voters: poll.voters,
  };
}

/** The winners' percentage over whoever voted, rounded, from 0 to 100 (0 without votes). */
export function pollEndPercentage(summary: Pick<PollEndSummary, 'winnerVotes' | 'voters'>) {
  if (summary.voters === 0) return 0;
  return Math.min(100, Math.round((summary.winnerVotes / summary.voters) * 100));
}

/**
 * What can be voted in a poll: the answers that exist, and only one if it doesn't allow
 * several. `null` if it's valid; otherwise, why (for the API, in English).
 */
export function voteRejection(
  poll: Pick<Poll, 'answers' | 'allowMultiselect'>,
  answerIds: readonly number[],
): string | null {
  const existing = new Set(poll.answers.map((answer) => answer.id));
  if (answerIds.some((id) => !existing.has(id))) return 'That answer isn’t in this poll.';
  if (!poll.allowMultiselect && answerIds.length > 1) {
    return 'This poll only takes one answer.';
  }
  return null;
}

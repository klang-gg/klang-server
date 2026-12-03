/**
 * What a poll's end notice says (`poll_result`, Klang 0.0.24, docs/02, polls): “The poll
 * *question* has ended. Winner: *answer* (12 votes, 60%).”, every tied answer on a tie, and
 * “… has ended with no votes.” if nobody voted.
 *
 * It's read from `pollEnd`, which the notice keeps, so it still reads after the poll is deleted.
 * Without it (a 0.0.23 API doesn't send it) it says only that a poll has ended.
 *
 * Pure: the row paints these sentences with their tags (`SafeTrans`), and a line (a reply's
 * quote, the search, the saved messages) says them without the tags.
 */
import {
  parseReactionEmoji,
  pollEndPercentage,
  type PollAnswer,
  type PollEndSummary,
} from '@klang/shared';

import type { Formatter } from '../i18n/format.js';

/** The `chat` keys of the notice's sentences. */
export type PollResultKey =
  | 'pollResult.ended'
  | 'pollResult.endedWithoutVotes'
  | 'pollResult.winner'
  | 'pollResult.tie'
  | 'pollResult.unknown';

/** One sentence: its key, its values and, for the outcome, the answers it names. */
export interface PollResultSentence {
  readonly key: PollResultKey;
  readonly values: Readonly<Record<string, string | number>>;
  /** The winners (one, or every tied one), to paint each with its emoji. */
  readonly answers?: readonly PollAnswer[];
}

/** How the numbers and the list are written, in the reader's language (`useFormatter`). */
export interface PollResultFormat {
  readonly percent: (fraction: number) => string;
  readonly list: (items: readonly string[]) => string;
}

/**
 * An answer as plain text: with its emoji in front if it's a Unicode one (a server's is an
 * image, and in a line only its answer is said).
 */
export function answerText(answer: PollAnswer): string {
  if (answer.emoji === null) return answer.text;
  return parseReactionEmoji(answer.emoji)?.kind === 'unicode'
    ? `${answer.emoji} ${answer.text}`
    : answer.text;
}

/** The notice's sentences: one if nobody voted (or it isn't known), two otherwise. */
export function pollResultSentences(
  pollEnd: PollEndSummary | undefined,
  format: PollResultFormat,
): PollResultSentence[] {
  if (pollEnd === undefined) return [{ key: 'pollResult.unknown', values: {} }];
  const question = { question: pollEnd.question };
  if (pollEnd.winners.length === 0) {
    return [{ key: 'pollResult.endedWithoutVotes', values: question }];
  }
  return [
    { key: 'pollResult.ended', values: question },
    {
      key: pollEnd.winners.length === 1 ? 'pollResult.winner' : 'pollResult.tie',
      values: {
        answers: format.list(pollEnd.winners.map(answerText)),
        count: pollEnd.winnerVotes,
        percent: format.percent(pollEndPercentage(pollEnd) / 100),
      },
      answers: pollEnd.winners,
    },
  ];
}

/** The format from the app's `Formatter` (`useFormatter`, or `formatter()` outside React). */
export function pollResultFormat(f: Pick<Formatter, 'number' | 'list'>): PollResultFormat {
  return {
    percent: (fraction) => f.number(fraction, { style: 'percent' }),
    list: (items) => f.list(items),
  };
}

/** The notice as plain text: its sentences, translated and without their tags. */
export function pollResultText(
  pollEnd: PollEndSummary | undefined,
  format: PollResultFormat,
  t: (key: PollResultKey, values: Readonly<Record<string, string | number>>) => string,
): string {
  return pollResultSentences(pollEnd, format)
    .map((sentence) => t(sentence.key, sentence.values).replaceAll(/<\/?[a-z]+>/g, ''))
    .join(' ');
}

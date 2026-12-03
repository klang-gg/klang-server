/**
 * A poll's end notice in the conversation (`poll_result`, Klang 0.0.24, docs/02, polls): a
 * system row like a thread's or a pin's. “The poll *question* has ended. Winner: *answer* (12
 * votes, 60%).”, every tied answer on a tie, “… with no votes” if nobody voted, and “View poll”,
 * which jumps to it. If the poll is known to be deleted, it says so instead of the link, like the
 * quote of a reply to a deleted message.
 */
import { parseReactionEmoji, type Message, type PollAnswer } from '@klang/shared';
import { Vote } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { pollResultFormat, pollResultSentences } from '../lib/poll-result.js';

import { CustomEmoji } from './custom-emoji.js';

/** One answer, with its emoji in front if it has one (a server's, as its image). */
function AnswerName({ answer }: { readonly answer: PollAnswer }) {
  const parsed = answer.emoji === null ? null : parseReactionEmoji(answer.emoji);
  return (
    <span className="font-medium text-primary">
      {parsed?.kind === 'custom' ? (
        <span aria-hidden="true">
          <CustomEmoji id={parsed.id} name={parsed.name} animated={parsed.animated} />{' '}
        </span>
      ) : parsed?.kind === 'unicode' ? (
        <span aria-hidden="true">{parsed.emoji} </span>
      ) : null}
      {answer.text}
    </span>
  );
}

/**
 * The winners, joined as the reader's language joins a list ("Tacos and Pizza"), each one with
 * its emoji. `Trans` hands it the plain text as children: it's ignored, the answers are painted.
 */
function AnswerList({
  answers,
}: {
  readonly answers: readonly PollAnswer[];
  readonly children?: ReactNode;
}) {
  const f = useFormatter();
  // The separators of the reader's language around a placeholder per answer (its index between
  // private-use characters), which is then swapped for the answer itself.
  const marks = answers.map((_, index) => `${String(index)}`);
  const pieces = f.list(marks).split(/(\d+)/);
  return (
    <>
      {pieces.map((piece, index) => {
        if (index % 2 === 0) return piece === '' ? null : <Fragment key={index}>{piece}</Fragment>;
        const answer = answers[Number(piece)];
        return answer ? <AnswerName key={index} answer={answer} /> : null;
      })}
    </>
  );
}

export function PollResultRow({
  message,
  time,
  pollDeleted,
  onJumpToMessage,
  actions,
}: {
  readonly message: Message;
  readonly time: string;
  /** The poll is loaded and was deleted: there's nowhere to jump. */
  readonly pollDeleted: boolean;
  readonly onJumpToMessage: (messageId: string) => void;
  /** Deleting the notice, for whoever can: mounted on hover, like in a message. */
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  // A deleted notice leaves no tombstone: there's nothing to read in it.
  if (message.deletedAt !== null) return null;
  const pollId = message.pollEnd?.pollMessageId ?? message.replyToId;
  const sentences = pollResultSentences(message.pollEnd, pollResultFormat(f));

  return (
    <div
      className="reveal relative flex items-center gap-3 py-1 pl-[18px] pr-4"
      data-poll-result={pollId ?? undefined}
    >
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center text-muted"
      >
        <Vote className="size-4" />
      </span>
      <p className="min-w-0 text-base text-secondary">
        {sentences.map((sentence) => (
          <Fragment key={sentence.key}>
            <SafeTrans
              t={t}
              i18nKey={sentence.key}
              values={sentence.values}
              {...(typeof sentence.values['count'] === 'number'
                ? { count: sentence.values['count'] }
                : {})}
              components={{
                question: <span className="font-medium text-primary" />,
                answers: <AnswerList answers={sentence.answers ?? []} />,
              }}
            />{' '}
          </Fragment>
        ))}
        {pollDeleted ? (
          <span className="text-muted">{t('pollResult.pollDeleted')}</span>
        ) : pollId ? (
          <button
            type="button"
            className="font-medium text-primary underline-offset-2 outline-none hover:underline focus-visible:underline"
            onClick={() => {
              onJumpToMessage(pollId);
            }}
          >
            {t('pollResult.viewPoll')}
          </button>
        ) : null}{' '}
        <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
          {time}
        </time>
      </p>
      {actions ? (
        <span className="absolute inset-y-0 right-4 flex items-center">{actions}</span>
      ) : null}
    </div>
  );
}

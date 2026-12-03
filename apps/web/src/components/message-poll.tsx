/**
 * A poll inside its message (docs/08, polls).
 *
 * Two views in the same card, which doesn't change size when going from one to the other:
 * **voting** (each answer is a row that's chosen, with a real radio or checkbox underneath,
 * so the keyboard and screen readers understand it as is) and **results** (each row with its
 * bar, its count and its percentage). Results show after you've voted, with the poll closed
 * or when asked for. What moves live arrives through the gateway (lib/polls.ts) and
 * repaints this row and nothing else.
 *
 * No accent except on "Vote" with something chosen (the card's action), and on your vote,
 * with the dissolved accent, like your reaction: it's yours. The winner, with light and its
 * trophy.
 */
import {
  isPollClosed,
  winningAnswers,
  votePercentage,
  voteCount,
  type Poll,
  type Message,
} from '@klang/shared';
import { Button, showToast, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Trophy } from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { isPending } from '../lib/messages.js';
import { useVote } from '../lib/polls.js';

import { PollAnswerEmoji } from './poll-answer-emoji.js';
import { PollVotes } from './poll-votes.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Asking for a poll to be closed: the conversation provides it, since it has the confirmation
 * (the same as the message menu's). Without it (outside a conversation), there's no button.
 */
export const PollCloseContext = createContext<((message: Message) => void) | null>(null);

/** "3 hours left", "1 day left", "Less than a minute left". */
function useTimeLeft(): (ms: number) => string {
  const { t } = useTranslation('chat');
  return (ms) => {
    if (ms >= DAY) return t('poll.daysLeft', { count: Math.floor(ms / DAY) });
    if (ms >= HOUR) return t('poll.hoursLeft', { count: Math.floor(ms / HOUR) });
    if (ms >= MINUTE) return t('poll.minutesLeft', { count: Math.floor(ms / MINUTE) });
    return t('poll.lessThanAMinuteLeft');
  };
}

/**
 * The time, refreshed right when what's read changes ("3 minutes left" becomes 2) and when
 * it expires, to paint it closed without waiting for its event. One timer per visible open
 * poll; none on the closed ones.
 */
function useNowUntil(expiresAt: string, open: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    const remaining = Date.parse(expiresAt) - now;
    if (remaining <= 0) return;
    // Until the number of minutes goes down (or it expires), and a bit more to pass it.
    const wait = (remaining % MINUTE || MINUTE) + 50;
    const timer = setTimeout(() => {
      setNow(Date.now());
    }, wait);
    return () => {
      clearTimeout(timer);
    };
  }, [now, expiresAt, open]);
  return now;
}

export function MessagePoll({
  message,
  poll,
  isMine,
}: {
  readonly message: Message;
  readonly poll: Poll;
  readonly isMine: boolean;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const timeLeft = useTimeLeft();
  const requestClose = useContext(PollCloseContext);
  const vote = useVote(message.channelId);
  const id = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);

  const now = useNowUntil(poll.expiresAt, poll.endedAt === null);
  const closed = isPollClosed(poll, now);
  const pending = isPending(message);
  const alreadyVoted = poll.me.length > 0;

  /** What's chosen before pressing "Vote" (or when changing the vote, starting from yours). */
  const [choice, setChoice] = useState<readonly number[] | null>(null);
  /** Looking at the results without having voted. */
  const [peeking, setPeeking] = useState(false);
  const [showVotes, setShowVotes] = useState(false);

  // Just sent (unconfirmed) it looks the way it will, but it can't be voted on yet.
  const voting = !closed && (choice !== null || (!alreadyVoted && !peeking));
  const chosen = choice ?? [];
  const leading = closed ? winningAnswers(poll) : new Set<number>();

  const submit = (answerIds: number[]): void => {
    vote.mutate(
      { messageId: message.id, answerIds },
      {
        onError: () => {
          showToast(t('poll.voteFailed'), { kind: 'error' });
        },
      },
    );
    setChoice(null);
    setPeeking(false);
    // Focus goes back to the question: what was below (the checkboxes) is gone, and this way
    // the screen reader reads the poll with the results.
    requestAnimationFrame(() => titleRef.current?.focus());
  };

  const choose = (answerId: number): void => {
    if (poll.allowMultiselect) {
      setChoice((previous) => {
        const current = previous ?? [];
        return current.includes(answerId)
          ? current.filter((id) => id !== answerId)
          : [...current, answerId];
      });
    } else {
      setChoice([answerId]);
    }
  };

  const status = closed ? t('poll.ended') : timeLeft(Math.max(0, Date.parse(poll.expiresAt) - now));

  let actions: ReactNode;
  if (voting) {
    actions = (
      <>
        {/* Removing the vote goes here, when changing it: at rest two buttons are enough. */}
        {alreadyVoted ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              submit([]);
            }}
          >
            {t('poll.removeVote')}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            // Back to the results: when changing the vote, without changing it; without
            // voting, peeking.
            setChoice(null);
            setPeeking(true);
          }}
        >
          {alreadyVoted ? t('poll.keepVote') : t('poll.showResults')}
        </Button>
        {/* The card's action: with the accent only if there's something to vote. */}
        <Button
          variant={chosen.length > 0 ? 'primary' : 'secondary'}
          size="sm"
          disabled={chosen.length === 0 || pending}
          onClick={() => {
            submit([...chosen]);
          }}
        >
          {t('poll.vote')}
        </Button>
      </>
    );
  } else if (!closed && !pending) {
    actions = alreadyVoted ? (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          setChoice(poll.me);
        }}
      >
        {t('poll.changeVote')}
      </Button>
    ) : (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          setPeeking(false);
        }}
      >
        {t('poll.backToVoting')}
      </Button>
    );
  }

  return (
    <section
      aria-labelledby={`${id}-question`}
      className="mt-1 w-full max-w-[440px] rounded-card bg-surface-raised p-3 shadow-raised sm:p-4"
    >
      <h3
        ref={titleRef}
        id={`${id}-question`}
        tabIndex={-1}
        className="text-balance break-words text-lg font-semibold text-primary outline-none"
      >
        {poll.question}
      </h3>
      {/* Once closed nothing is chosen any more: the footer says so. */}
      {closed ? null : (
        <p className="pt-0.5 text-sm text-muted">
          {poll.allowMultiselect ? t('poll.chooseMany') : t('poll.chooseOne')}
        </p>
      )}

      {voting ? (
        <fieldset className="flex flex-col gap-1.5 pt-3">
          <legend className="sr-only">{poll.question}</legend>
          {poll.answers.map((answer) => {
            const checked = chosen.includes(answer.id);
            return (
              <label
                key={answer.id}
                className={cn(
                  'flex min-h-11 cursor-pointer items-center gap-3 rounded-ui px-3 py-2 text-base has-[input:disabled]:cursor-default',
                  'ring-1 ring-inset transition-[background-color,box-shadow] duration-150 ease-out',
                  'has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-accent-hover',
                  checked
                    ? 'bg-surface-selected text-primary ring-line-strong'
                    : 'bg-surface-base text-secondary ring-line hover:bg-surface-hover hover:text-primary',
                )}
              >
                <input
                  type={poll.allowMultiselect ? 'checkbox' : 'radio'}
                  name={`${id}-answer`}
                  value={answer.id}
                  checked={checked}
                  disabled={pending}
                  onChange={() => {
                    choose(answer.id);
                  }}
                  className="sr-only"
                />
                {answer.emoji === null ? null : <PollAnswerEmoji emoji={answer.emoji} />}
                <span className="min-w-0 flex-1 break-words">{answer.text}</span>
                {/* Its shape says what it is: a circle, one; a square, several. Checked, filled
                    with the text colour and with its mark: light, not accent. */}
                <span
                  aria-hidden="true"
                  data-still-icons
                  className={cn(
                    'flex size-5 shrink-0 items-center justify-center ring-[1.5px] ring-inset transition-colors duration-150 ease-out',
                    poll.allowMultiselect ? 'rounded-[6px]' : 'rounded-full',
                    checked ? 'bg-primary text-surface-base ring-primary' : 'ring-line-strong',
                  )}
                >
                  {checked ? <Check className="size-3.5" strokeWidth={3} /> : null}
                </span>
              </label>
            );
          })}
        </fieldset>
      ) : (
        <ul className="flex flex-col gap-1.5 pt-3">
          {poll.answers.map((answer) => {
            const count = voteCount(poll, answer.id);
            const percent = votePercentage(poll, answer.id);
            const mine = poll.me.includes(answer.id);
            const wins = leading.has(answer.id);
            return (
              <li
                key={answer.id}
                // Clipped with clip-path and not only with overflow: the bar is animated on the
                // GPU, and Chromium doesn't always clip it with the radius (its colour peeked
                // out at the corners). The border goes on top, in its own layer: the bar
                // covered it.
                className="relative isolate flex min-h-11 items-center gap-2 overflow-hidden rounded-ui px-3 py-2 text-base [clip-path:inset(0_round_var(--radius-ui))] sm:gap-3"
              >
                {/* The bar: scaled on X (animated on the GPU), behind the text. */}
                <span
                  aria-hidden="true"
                  style={{ transform: `scaleX(${String(percent / 100)})` }}
                  className={cn(
                    'absolute inset-y-0 left-0 w-full origin-left transition-transform duration-300 ease-out motion-reduce:transition-none',
                    mine ? 'bg-accent-soft' : wins ? 'bg-surface-selected' : 'bg-surface-hover',
                  )}
                />
                <span className="sr-only">
                  {t('poll.result', {
                    answer: answer.text,
                    count,
                    percent: f.number(percent / 100, { style: 'percent' }),
                  })}
                  {mine ? ` ${t('poll.isYourVote')}` : ''}
                  {wins ? ` ${t('poll.isWinner')}` : ''}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none absolute inset-0 z-10 rounded-[inherit] ring-1 ring-inset',
                    wins ? 'ring-line-strong' : 'ring-line',
                  )}
                />
                <span
                  aria-hidden="true"
                  className="relative flex min-w-0 flex-1 items-center gap-2 sm:gap-3"
                >
                  {answer.emoji === null ? null : <PollAnswerEmoji emoji={answer.emoji} />}
                  <span
                    className={cn(
                      'min-w-0 break-words',
                      wins || mine ? 'font-medium text-primary' : 'text-secondary',
                    )}
                  >
                    {answer.text}
                  </span>
                  <span data-still-icons className="flex shrink-0 items-center gap-1">
                    {mine ? <Check className="size-4 text-accent-text" strokeWidth={2.5} /> : null}
                    {wins ? <Trophy className="size-4 text-primary" /> : null}
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  data-tabular
                  className="relative flex shrink-0 items-baseline gap-2 text-sm"
                >
                  <span className="hidden text-muted sm:inline">{f.number(count)}</span>
                  <span className="w-10 text-right font-medium text-primary">
                    {f.number(percent / 100, { style: 'percent' })}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {/* What it says goes whole on its line; the buttons, on the right, drop to the next one
          if they don't fit (on mobile, or with four). */}
      <footer className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-3">
        <p className="flex shrink-0 items-center gap-x-3 whitespace-nowrap text-sm text-muted">
          <span data-tabular>{t('poll.votes', { count: poll.voters })}</span>
          <span>{status}</span>
        </p>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
          {poll.voters > 0 && !voting ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setShowVotes(true);
              }}
            >
              {t('poll.viewVotes')}
            </Button>
          ) : null}
          {isMine && !closed && !pending && !voting && requestClose ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                requestClose(message);
              }}
            >
              {t('poll.close')}
            </Button>
          ) : null}
          {actions}
        </div>
      </footer>

      {showVotes ? (
        <PollVotes
          channelId={message.channelId}
          messageId={message.id}
          poll={poll}
          onClose={() => {
            setShowVotes(false);
          }}
        />
      ) : null}
    </section>
  );
}

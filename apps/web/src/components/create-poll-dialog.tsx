/**
 * Creating a poll (docs/08, polls), from the composer's button.
 *
 * A single-column dialog, top to bottom the way you think it: the question, the answers (each
 * with its optional emoji, which opens the usual picker), how long it lasts (in the well of
 * buttons, the chosen one lit) and whether more than one can be picked. "Post" is the only
 * action with the accent, and it only works with the question and two answers written; the
 * ones left empty don't go out. Enter in an answer moves to the next one (or adds one).
 */
import {
  POLL_DURATIONS,
  DEFAULT_POLL_DURATION,
  POLL_QUESTION_MAX_LENGTH,
  POLL_ANSWER_MAX_LENGTH,
  POLL_MAX_ANSWERS,
  POLL_MIN_ANSWERS,
  reactionText,
  type CreatePoll,
  type PollDuration,
} from '@klang/shared';
import {
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  TextField,
  cn,
} from '@klang/ui';
import { Plus, X } from '@klang/ui/icons';
import { SmilePlus } from 'lucide-react';
import { useId, useRef, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { PollAnswerEmoji } from './poll-answer-emoji.js';

interface AnswerDraft {
  /** Only for React's `key`: rows are removed from the middle. */
  readonly id: number;
  readonly text: string;
  readonly emoji: string | null;
}

/** What each duration is called: "1 hour", "3 days", "1 week". */
const DURATION_KEY = {
  1: 'poll.create.durations.h1',
  4: 'poll.create.durations.h4',
  8: 'poll.create.durations.h8',
  24: 'poll.create.durations.h24',
  72: 'poll.create.durations.h72',
  168: 'poll.create.durations.h168',
} as const satisfies Record<PollDuration, string>;

let nextId = 0;
const newDraft = (): AnswerDraft => ({ id: nextId++, text: '', emoji: null });

export function CreatePollDialog({
  open,
  onOpenChange,
  onPublish,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPublish: (poll: CreatePoll) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const id = useId();
  const [question, setQuestion] = useState('');
  const [answers, setAnswers] = useState<readonly AnswerDraft[]>(() => [newDraft(), newDraft()]);
  const [duration, setDuration] = useState<PollDuration>(DEFAULT_POLL_DURATION);
  const [multiple, setMultiple] = useState(false);
  const [emojiFor, setEmojiFor] = useState<number | null>(null);
  const inputsRef = useRef(new Map<number, HTMLInputElement>());

  const written = answers.filter((answer) => answer.text.trim() !== '');
  const valid = question.trim() !== '' && written.length >= POLL_MIN_ANSWERS;

  const reset = (): void => {
    setQuestion('');
    setAnswers([newDraft(), newDraft()]);
    setDuration(DEFAULT_POLL_DURATION);
    setMultiple(false);
  };

  const update = (answerId: number, change: Partial<AnswerDraft>): void => {
    setAnswers((previous) => previous.map((a) => (a.id === answerId ? { ...a, ...change } : a)));
  };

  const add = (): AnswerDraft | null => {
    if (answers.length >= POLL_MAX_ANSWERS) return null;
    const another = newDraft();
    setAnswers((previous) => [...previous, another]);
    return another;
  };

  const focus = (answerId: number): void => {
    requestAnimationFrame(() => inputsRef.current.get(answerId)?.focus());
  };

  const publish = (event?: SyntheticEvent): void => {
    event?.preventDefault();
    if (!valid) return;
    onPublish({
      question: question.trim(),
      answers: written.map((answer) => ({
        text: answer.text.trim(),
        ...(answer.emoji === null ? {} : { emoji: answer.emoji }),
      })),
      allowMultiselect: multiple,
      duration,
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={t('poll.create.title')}
        size="md"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={!valid}>
              {t('poll.create.publish')}
            </Button>
          </>
        }
      >
        <form id={`${id}-form`} onSubmit={publish} className="flex flex-col gap-5">
          <TextField
            label={t('poll.create.question')}
            placeholder={t('poll.create.questionPlaceholder')}
            value={question}
            maxLength={POLL_QUESTION_MAX_LENGTH}
            // The first field: you type right after opening.
            autoFocus
            onChange={(event) => {
              setQuestion(event.target.value.replace(/[\r\n]+/g, ' '));
            }}
            hint={
              question.length > POLL_QUESTION_MAX_LENGTH - 50
                ? t('poll.create.charactersLeft', {
                    count: POLL_QUESTION_MAX_LENGTH - question.length,
                  })
                : undefined
            }
          />

          <fieldset className="flex flex-col gap-1.5">
            <legend className="pb-1.5 text-sm font-medium text-secondary">
              {t('poll.create.replies')}
            </legend>
            {answers.map((answer, index) => {
              const position = index + 1;
              const next = answers[index + 1];
              return (
                <div key={answer.id} className="flex items-center gap-1.5">
                  <Popover
                    // Modal: opened from a dialog, the dialog's scroll lock took the wheel away
                    // from the emoji list, which goes in its own layer outside it.
                    modal
                    open={emojiFor === answer.id}
                    onOpenChange={(value: boolean) => {
                      setEmojiFor(value ? answer.id : null);
                    }}
                  >
                    <PopoverTrigger asChild>
                      <IconButton
                        label={t('poll.create.emojiOf', { number: position })}
                        tooltip="top"
                        onPointerEnter={preloadEmojiPicker}
                        onFocus={preloadEmojiPicker}
                        className="rounded-full"
                      >
                        {answer.emoji === null ? (
                          <SmilePlus aria-hidden="true" />
                        ) : (
                          <PollAnswerEmoji emoji={answer.emoji} />
                        )}
                      </IconButton>
                    </PopoverTrigger>
                    <PopoverContent>
                      <EmojiPicker
                        onSelect={(picked) => {
                          update(answer.id, {
                            emoji: picked.kind === 'unicode' ? picked.emoji : reactionText(picked),
                          });
                          setEmojiFor(null);
                        }}
                      />
                    </PopoverContent>
                  </Popover>
                  <Input
                    ref={(input) => {
                      if (input) inputsRef.current.set(answer.id, input);
                      else inputsRef.current.delete(answer.id);
                    }}
                    aria-label={t('poll.create.answerN', { number: position })}
                    placeholder={t('poll.create.answerPlaceholder')}
                    value={answer.text}
                    maxLength={POLL_ANSWER_MAX_LENGTH}
                    onChange={(event) => {
                      update(answer.id, { text: event.target.value });
                    }}
                    onKeyDown={(event) => {
                      // Enter moves to the next answer, or adds one; with everything written,
                      // on the last one, it publishes (the form does it by itself).
                      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                      if (next) {
                        event.preventDefault();
                        focus(next.id);
                        return;
                      }
                      if (answer.text.trim() !== '') {
                        const another = add();
                        if (another) {
                          event.preventDefault();
                          focus(another.id);
                        }
                      }
                    }}
                    className="min-w-0 flex-1"
                  />
                  {answer.emoji === null ? null : (
                    <IconButton
                      label={t('poll.create.removeEmoji')}
                      tooltip="top"
                      size="sm"
                      onClick={() => {
                        update(answer.id, { emoji: null });
                      }}
                    >
                      <X aria-hidden="true" />
                    </IconButton>
                  )}
                  {answers.length > POLL_MIN_ANSWERS ? (
                    <IconButton
                      label={t('poll.create.removeAnswer', { number: position })}
                      tooltip="top"
                      size="sm"
                      onClick={() => {
                        setAnswers((previous) => previous.filter((a) => a.id !== answer.id));
                      }}
                    >
                      <X aria-hidden="true" />
                    </IconButton>
                  ) : (
                    // The same gap, so the fields don't change width.
                    <span aria-hidden="true" className="size-8 shrink-0" />
                  )}
                </div>
              );
            })}
            {answers.length < POLL_MAX_ANSWERS ? (
              <Button
                variant="ghost"
                size="sm"
                className="self-start"
                onClick={() => {
                  const another = add();
                  if (another) focus(another.id);
                }}
              >
                <Plus aria-hidden="true" />
                {t('poll.create.add')}
              </Button>
            ) : null}
          </fieldset>

          <fieldset>
            <legend className="pb-1.5 text-sm font-medium text-secondary">
              {t('poll.create.duration')}
            </legend>
            {/* The usual well of buttons, the chosen one lit. */}
            <div
              role="radiogroup"
              aria-label={t('poll.create.duration')}
              className="grid grid-cols-3 gap-1 rounded-ui bg-surface-ground p-1 sm:grid-cols-6"
            >
              {POLL_DURATIONS.map((hours) => {
                const chosen = hours === duration;
                return (
                  <button
                    key={hours}
                    type="button"
                    role="radio"
                    aria-checked={chosen}
                    onClick={() => {
                      setDuration(hours);
                    }}
                    className={cn(
                      'h-8 rounded-[6px] px-2 text-sm font-medium outline-none',
                      'transition-[background-color,color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
                      chosen
                        ? 'bg-surface-selected text-primary shadow-raised'
                        : 'text-secondary hover:text-primary',
                    )}
                  >
                    {t(DURATION_KEY[hours])}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p id={`${id}-multiple`} className="text-base font-medium text-primary">
                {t('poll.create.multiple')}
              </p>
              <p className="text-sm text-muted">{t('poll.create.multipleHelp')}</p>
            </div>
            <Switch
              checked={multiple}
              onCheckedChange={setMultiple}
              label={t('poll.create.multiple')}
            />
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

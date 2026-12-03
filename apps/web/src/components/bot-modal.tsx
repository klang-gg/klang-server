/**
 * A bot's modal (Klang 0.0.27, U6; docs/08, "Componentes de bots"; docs/12, C.5): the form a bot
 * opens with the callback 9, as a dialog like the app's others. Its title, then its components in
 * order: a label (its text, its description and its control: a one-line or a paragraph text input,
 * one of the five selects, or since 0.0.28 a radio group, a checkbox group, a checkbox or a file
 * upload, bot-modal-fields.tsx) or a text display (the messages' Markdown). "Cancel" closes it and
 * sends nothing; "Submit" checks every field as the server does and sends it (after the files
 * being uploaded are up).
 *
 * Mounted by each conversation (`BotModalHost`), which lends it what its selects and its Markdown
 * need (the people's search, the roles, the channels, the mentions). Only the first conversation of
 * the modal's channel shows it (lib/bot-modals.ts).
 */
import { ComponentType } from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, Input, cn, showToast, useUiTexts } from '@klang/ui';
import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  closeModal,
  isRequired,
  initialModalValues,
  isSelectField,
  modalFields,
  modalProblems,
  registerModalHost,
  showsCounter,
  submitModal,
  textMaxLength,
  useHostedModal,
  useModalShown,
  type FieldProblem,
  type ModalField,
  type ModalValue,
  type ModalValues,
  type OpenModal,
} from '../lib/bot-modals.js';

import {
  CheckboxControl,
  CheckboxGroupControl,
  FileUploadControl,
  RadioGroupControl,
  fileValues,
  useModalFiles,
  type FileNotice,
} from './bot-modal-fields.js';
import { BotTag } from './bot-tag.js';
import { ComponentSelect } from './component-select.js';
import type { ComponentsEnvironment } from './message-components.js';

/** The conversation's modal, if a bot opened one in its channel from this tab. */
export function BotModalHost({
  channelId,
  env,
}: {
  readonly channelId: string;
  readonly env: ComponentsEnvironment;
}) {
  const hostId = useId();
  // Subscribing to the modals' store, an outside system: while mounted, this conversation can
  // show its channel's.
  useEffect(() => registerModalHost(channelId, hostId), [channelId, hostId]);
  const entry = useHostedModal(channelId, hostId);
  const shown = useModalShown();
  if (entry === null) return null;
  // A new modal is a new form: its own values and errors.
  return <BotModal key={entry.modal.id} entry={entry} shown={shown} env={env} />;
}

/** A field's mistake, in words. */
function useProblemText(): (field: ModalField, problem: FieldProblem) => string {
  const { t } = useTranslation('chat');
  return (field, problem) => {
    const text = field.type === ComponentType.TEXT_INPUT;
    const files = field.type === ComponentType.FILE_UPLOAD;
    switch (problem.code) {
      case 'missing_required':
        return text
          ? t('modals.problem.requiredText')
          : files
            ? t('modals.problem.requiredFiles')
            : t('modals.problem.requiredSelect');
      case 'too_short':
        return t('modals.problem.tooShort', { count: problem.limit ?? 0 });
      case 'too_long':
        return t('modals.problem.tooLong', { count: problem.limit ?? 0 });
      case 'too_few':
        return files
          ? t('modals.problem.tooFewFiles', { count: problem.limit ?? 0 })
          : t('modals.problem.tooFew', { count: problem.limit ?? 0 });
      case 'too_many':
        return files
          ? t('modals.problem.tooManyFiles', { count: problem.limit ?? 0 })
          : t('modals.problem.tooMany', { count: problem.limit ?? 0 });
      case 'file_type':
        return t('modals.problem.fileType');
      case 'file_too_large':
        return t('modals.problem.fileTooLarge');
      case 'unknown_file':
        return t('modals.problem.unknownFile');
      case 'not_an_option':
      case 'unknown_reference':
      case 'duplicate_value':
        return t('modals.problem.unavailable');
      default:
        return t('modals.problem.invalid');
    }
  };
}

/** The textarea's look: `TextAreaField`'s (@klang/ui), with its label laid out here. */
const TEXTAREA = cn(
  'block w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary sm:text-base',
  '[field-sizing:content] min-h-[calc(3lh+1rem)] max-h-[calc(8lh+1rem)]',
  'ring-1 ring-inset ring-line outline-none',
  'transition-[box-shadow] duration-150 ease-out',
  'placeholder:text-muted',
  'hover:ring-line-strong/60',
  'focus-visible:ring-2 focus-visible:ring-accent-hover',
  'disabled:cursor-not-allowed disabled:opacity-50',
  'aria-[invalid=true]:ring-danger',
);

function BotModal({
  entry,
  shown,
  env,
}: {
  readonly entry: OpenModal;
  readonly shown: boolean;
  readonly env: ComponentsEnvironment;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const ui = useUiTexts();
  const problemText = useProblemText();
  const baseId = useId();
  const formId = `${baseId}-form`;
  const { modal, origin } = entry;
  const [values, setValues] = useState<ModalValues>(() => initialModalValues(modal.components));
  const uploads = useModalFiles(modal.channelId);
  /** What's sent: the values, with each file upload's files already up. */
  const sent = useMemo<ModalValues>(
    () => ({ ...values, ...fileValues(uploads.files) }),
    [values, uploads.files],
  );
  /** After the first Submit, the mistakes show, and go as they're fixed. */
  const [checked, setChecked] = useState(false);
  /** What the server said about a field, for the value it had: it goes once that changes. */
  const [server, setServer] = useState<{
    readonly customId: string;
    readonly problem: FieldProblem;
    readonly value: ModalValue | undefined;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const problems = useMemo(() => modalProblems(modal.components, sent), [modal.components, sent]);
  const fieldId = (customId: string): string => `${baseId}-field-${customId}`;
  const firstField = modal.components.find((component) => component.type === ComponentType.LABEL);

  const shownProblem = (customId: string): FieldProblem | null => {
    if (checked && problems[customId] !== undefined) return problems[customId];
    if (server?.customId === customId && server.value === sent[customId]) return server.problem;
    return null;
  };

  const focusField = (customId: string): void => {
    document.getElementById(fieldId(customId))?.focus();
  };

  const submit = async (event?: SyntheticEvent): Promise<void> => {
    event?.preventDefault();
    // While files are going up it waits (the button says so).
    if (sending || uploads.uploading) return;
    setChecked(true);
    setFailure(null);
    const wrong = modalFields(modal.components).find(
      (field) => problems[field.customId] !== undefined,
    );
    if (wrong !== undefined) {
      focusField(wrong.customId);
      return;
    }
    setSending(true);
    const result = await submitModal(entry, sent);
    setSending(false);
    if (result.ok) {
      closeModal(modal.id);
      return;
    }
    if (result.kind === 'gone') {
      closeModal(modal.id);
      showToast(t('modals.gone'), { kind: 'error' });
      return;
    }
    if (result.kind === 'field') {
      setServer({
        customId: result.customId,
        problem: result.problem,
        value: sent[result.customId],
      });
      focusField(result.customId);
      return;
    }
    setFailure(result.message ?? t('modals.failed'));
  };

  /** Why some files chosen weren't taken, in words. */
  const noticeText = (notice: FileNotice): string =>
    notice.kind === 'type'
      ? t('modals.problem.fileType')
      : t('modals.problem.tooManyFiles', { count: notice.max });

  const setValue = (customId: string, value: ModalValue): void => {
    setValues((before) => ({ ...before, [customId]: value }));
  };

  const application = origin.application;

  return (
    <Dialog
      open={shown}
      onOpenChange={(open: boolean) => {
        // While it's being sent it stays: the answer decides.
        if (!open && !sending) closeModal(modal.id);
      }}
    >
      <DialogContent
        title={modal.title}
        size="md"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={sending}
              onClick={() => {
                closeModal(modal.id);
              }}
            >
              {t('modals.cancel')}
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={uploads.uploading}
              aria-busy={sending || uploads.uploading || undefined}
            >
              {sending
                ? t('modals.sending')
                : uploads.uploading
                  ? t('modals.files.waiting')
                  : t('modals.submit')}
            </Button>
          </>
        }
      >
        <form
          id={formId}
          noValidate
          data-bot-modal={modal.customId}
          onSubmit={(event) => {
            void submit(event);
          }}
          className="flex flex-col gap-5"
        >
          {application === null ? null : (
            <p data-modal-app="" className="flex min-w-0 items-center gap-2 text-sm text-secondary">
              <Avatar name={application.name} src={application.iconUrl} size="xs" />
              <span className="truncate">{application.name}</span>
              <BotTag tooltip={false} />
            </p>
          )}
          {modal.components.map((component, index) => {
            if (component.type === ComponentType.TEXT_DISPLAY) {
              return (
                <div
                  key={`text-${String(index)}`}
                  data-modal-text=""
                  className="whitespace-pre-wrap break-words text-message text-primary"
                >
                  {env.renderMarkdown(component.content)}
                </div>
              );
            }
            const field = component.component;
            const customId = field.customId;
            const problem = shownProblem(customId);
            const id = fieldId(customId);
            const autoFocus = component === firstField;
            const error = problem === null ? null : problemText(field, problem);
            if (field.type === ComponentType.CHECKBOX) {
              // Its own label: the text goes beside the box.
              return (
                <CheckboxControl
                  key={customId}
                  id={id}
                  field={field}
                  label={component.label}
                  description={component.description}
                  value={values[customId] === true}
                  disabled={sending}
                  autoFocus={autoFocus}
                  onChange={(checked) => {
                    setValue(customId, checked);
                  }}
                />
              );
            }
            const notice = uploads.notices[customId] ?? null;
            return (
              <ModalFieldBox
                key={customId}
                id={id}
                group={field.type !== ComponentType.TEXT_INPUT && !isSelectField(field)}
                label={component.label}
                description={component.description}
                required={isRequired(field)}
                error={notice === null ? error : noticeText(notice)}
                counter={
                  field.type === ComponentType.TEXT_INPUT
                    ? { length: stringOf(values[customId]).length, max: textMaxLength(field) }
                    : null
                }
                optionalText={t('modals.optional')}
                counterText={ui.characterCount}
              >
                {(describedBy) => {
                  const group = {
                    id,
                    labelId: `${id}-label`,
                    describedBy,
                    invalid: problem !== null,
                    required: isRequired(field),
                    disabled: sending,
                    autoFocus,
                  };
                  switch (field.type) {
                    case ComponentType.TEXT_INPUT:
                      return (
                        <TextControl
                          id={id}
                          field={field}
                          value={stringOf(values[customId])}
                          invalid={problem !== null}
                          describedBy={describedBy}
                          autoFocus={autoFocus}
                          disabled={sending}
                          onChange={(text) => {
                            setValue(customId, text);
                          }}
                          onSubmit={() => {
                            void submit();
                          }}
                        />
                      );
                    case ComponentType.RADIO_GROUP:
                      return (
                        <RadioGroupControl
                          {...group}
                          field={field}
                          value={stringOf(values[customId])}
                          onChange={(next) => {
                            setValue(customId, next);
                          }}
                        />
                      );
                    case ComponentType.CHECKBOX_GROUP:
                      return (
                        <CheckboxGroupControl
                          {...group}
                          field={field}
                          value={valuesOf(values[customId])}
                          onChange={(next) => {
                            setValue(customId, next);
                          }}
                        />
                      );
                    case ComponentType.FILE_UPLOAD:
                      return (
                        <FileUploadControl
                          {...group}
                          field={field}
                          files={uploads.files[customId] ?? []}
                          onAdd={(chosen) => {
                            uploads.add(field, chosen);
                          }}
                          onRemove={(key) => {
                            uploads.remove(customId, key);
                          }}
                        />
                      );
                    default:
                      return (
                        <ComponentSelect
                          select={field}
                          env={env}
                          disabled={sending}
                          pressed={false}
                          className="max-w-none"
                          field={{
                            id,
                            label: component.label,
                            value: valuesOf(values[customId]),
                            onChange: (next) => {
                              setValue(customId, next);
                            },
                            required: isRequired(field),
                            invalid: problem !== null,
                            describedBy,
                            autoFocus,
                          }}
                        />
                      );
                  }
                }}
              </ModalFieldBox>
            );
          })}

          {failure === null ? null : (
            <p role="alert" className="text-sm text-danger-text">
              {failure}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

function stringOf(value: ModalValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function valuesOf(value: ModalValue | undefined): readonly string[] {
  return Array.isArray(value) ? (value as readonly string[]) : [];
}

/**
 * A label of the modal: its text (and "Optional" beside it if it isn't required), its description,
 * the control, and under it the mistake and, near the limit, the count. For a group of choices or
 * a file upload (`group`) the text isn't a `<label>` (it would tick the first option): it names
 * the group by its id (`<id>-label`).
 */
function ModalFieldBox({
  id,
  group = false,
  label,
  description,
  required,
  error,
  counter,
  optionalText,
  counterText,
  children,
}: {
  readonly id: string;
  readonly group?: boolean;
  readonly label: string;
  readonly description: string | undefined;
  readonly required: boolean;
  readonly error: string | null;
  readonly counter: { readonly length: number; readonly max: number } | null;
  readonly optionalText: string;
  readonly counterText: (written: number, max: number) => string;
  readonly children: (describedBy: string | undefined) => ReactNode;
}) {
  const hasDescription = description !== undefined && description !== '';
  const counting = counter !== null && showsCounter(counter.length, counter.max);
  const describedBy =
    [
      hasDescription ? `${id}-description` : null,
      error === null ? null : `${id}-error`,
      counting ? `${id}-counter` : null,
    ]
      .filter((part) => part !== null)
      .join(' ') || undefined;
  return (
    <div className="flex flex-col gap-1.5" data-modal-field={id}>
      {group ? (
        <p className="flex items-baseline gap-2 text-sm font-medium text-secondary">
          <span id={`${id}-label`} className="min-w-0 break-words">
            {label}
          </span>
          {required ? null : (
            <span className="shrink-0 font-normal text-muted">{optionalText}</span>
          )}
        </p>
      ) : (
        <label
          htmlFor={id}
          className="flex items-baseline gap-2 text-sm font-medium text-secondary"
        >
          <span className="min-w-0 break-words">{label}</span>
          {required ? null : (
            <span className="shrink-0 font-normal text-muted">{optionalText}</span>
          )}
        </label>
      )}
      {hasDescription ? (
        <p id={`${id}-description`} className="-mt-0.5 text-sm text-muted">
          {description}
        </p>
      ) : null}
      {children(describedBy)}
      {error !== null || counting ? (
        <div className="flex items-start gap-3">
          {error === null ? (
            <span className="flex-1" />
          ) : (
            <p id={`${id}-error`} role="alert" className="flex-1 text-sm text-danger-text">
              {error}
            </p>
          )}
          {counting ? (
            <p
              id={`${id}-counter`}
              data-modal-counter=""
              className={cn(
                'shrink-0 text-xs tabular-nums',
                counter.length >= counter.max ? 'text-secondary' : 'text-muted',
              )}
            >
              <span aria-hidden="true">
                {counter.length}/{counter.max}
              </span>
              <span className="sr-only">{counterText(counter.length, counter.max)}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** A text input: one line (Enter sends) or a paragraph (Ctrl or Cmd + Enter sends). */
function TextControl({
  id,
  field,
  value,
  invalid,
  describedBy,
  autoFocus,
  disabled,
  onChange,
  onSubmit,
}: {
  readonly id: string;
  readonly field: Extract<ModalField, { type: 4 }>;
  readonly value: string;
  readonly invalid: boolean;
  readonly describedBy: string | undefined;
  readonly autoFocus: boolean;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
}) {
  const common = {
    id,
    value,
    // The browser stops at the limit; the minimum is checked on sending, with its words.
    maxLength: textMaxLength(field),
    placeholder: field.placeholder,
    autoFocus,
    readOnly: disabled,
    'aria-required': isRequired(field) || undefined,
    'aria-invalid': invalid || undefined,
    'aria-describedby': describedBy,
    'data-modal-input': field.customId,
  };
  if (field.style === 2) {
    return (
      <textarea
        {...common}
        className={TEXTAREA}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
    );
  }
  return (
    <Input
      {...common}
      type="text"
      onChange={(event) => {
        // One line: a pasted line break is a space.
        onChange(event.target.value.replace(/[\r\n]+/g, ' '));
      }}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onSubmit();
        }
      }}
    />
  );
}

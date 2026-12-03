/**
 * The modal fields of Klang 0.0.28 (U7; docs/08, "Los modales"): a radio group, a checkbox group,
 * a checkbox and a file upload, in a bot's modal (bot-modal.tsx). The choices are the poll's rows
 * (docs/08, "Encuestas"): a real radio or checkbox underneath, so the keyboard (Tab, Space, the
 * arrows) and the screen reader take them as what they are; the shape says which (a circle, one;
 * a square, several) and what's chosen is marked with light, never with the accent. The files go
 * up the normal way as soon as they're chosen (lib/attachments.ts: a signed URL and straight to
 * storage), each in its row with its state, and the modal only sends their ids.
 */
import {
  ComponentType,
  fileMatchesTypes,
  type CheckboxComponent,
  type CheckboxGroupComponent,
  type FileUploadComponent,
  type RadioGroupComponent,
} from '@klang/shared';
import { IconButton, cn } from '@klang/ui';
import { Check, FileText, Upload, X } from '@klang/ui/icons';
import { CircleAlert, LoaderCircle } from 'lucide-react';
import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { attachmentError, uploadAttachment } from '../lib/attachments.js';
import { fileAccept, valueBounds } from '../lib/bot-modals.js';

/** One row of a radio group or a checkbox group, as a poll's answer. */
function ChoiceRow({
  type,
  name,
  inputId,
  value,
  label,
  description,
  checked,
  disabled,
  dimmed,
  invalid = false,
  autoFocus,
  onChange,
  onClickChecked,
}: {
  readonly type: 'radio' | 'checkbox';
  readonly name: string;
  readonly inputId: string | undefined;
  readonly value: string;
  readonly label: ReactNode;
  readonly description: string | undefined;
  readonly checked: boolean;
  readonly disabled: boolean;
  /** At a checkbox group's maximum, the rows left can't be ticked. */
  readonly dimmed: boolean;
  /** A mistake in its field: the rows' thread goes red, as a text input's well. */
  readonly invalid?: boolean;
  readonly autoFocus: boolean;
  readonly onChange: (checked: boolean) => void;
  /** A radio already chosen, clicked again (an optional one is emptied). */
  readonly onClickChecked?: () => void;
}) {
  return (
    <label
      data-modal-choice={value}
      className={cn(
        'flex min-h-11 cursor-pointer items-center gap-3 rounded-ui px-3 py-2 text-base',
        'ring-1 ring-inset transition-[background-color,box-shadow,opacity] duration-150 ease-out',
        'has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-accent-hover',
        'has-[input:disabled]:cursor-default',
        dimmed && 'opacity-60',
        checked
          ? 'bg-surface-selected text-primary ring-line-strong'
          : cn(
              'bg-surface-ground text-secondary hover:bg-surface-hover hover:text-primary',
              invalid ? 'ring-danger' : 'ring-line',
            ),
      )}
    >
      <input
        type={type}
        id={inputId}
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
        onClick={() => {
          if (checked && type === 'radio') onClickChecked?.();
        }}
        className="sr-only"
      />
      <span className="min-w-0 flex-1 break-words">
        <span className="block">{label}</span>
        {description === undefined || description === '' ? null : (
          <span className="block pt-0.5 text-sm text-muted">{description}</span>
        )}
      </span>
      <span
        aria-hidden="true"
        data-still-icons
        className={cn(
          'flex size-5 shrink-0 items-center justify-center ring-[1.5px] ring-inset transition-colors duration-150 ease-out',
          type === 'checkbox' ? 'rounded-[6px]' : 'rounded-full',
          checked ? 'bg-primary text-surface-base ring-primary' : 'ring-line-strong',
        )}
      >
        {checked ? (
          type === 'checkbox' ? (
            <Check className="size-3.5" strokeWidth={3} />
          ) : (
            <span className="size-2 rounded-full bg-surface-base" />
          )
        ) : null}
      </span>
    </label>
  );
}

/** What a group of choices gets from its field box. */
interface GroupProps {
  /** The field's id: the first input (or the chosen one) takes it, so focusing it works. */
  readonly id: string;
  /** The label's id: the group is named by it. */
  readonly labelId: string;
  readonly describedBy: string | undefined;
  readonly invalid: boolean;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly autoFocus: boolean;
}

/** A radio group (21): one of its options, or none if it isn't required. */
export function RadioGroupControl({
  field,
  value,
  onChange,
  ...group
}: GroupProps & {
  readonly field: RadioGroupComponent;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const focused = field.options.some((option) => option.value === value)
    ? value
    : field.options[0]?.value;
  return (
    <div
      role="radiogroup"
      aria-labelledby={group.labelId}
      aria-describedby={group.describedBy}
      aria-required={group.required || undefined}
      aria-invalid={group.invalid || undefined}
      data-modal-input={field.customId}
      className="flex flex-col gap-1.5"
    >
      {field.options.map((option) => (
        <ChoiceRow
          key={option.value}
          type="radio"
          name={group.id}
          inputId={option.value === focused ? group.id : undefined}
          value={option.value}
          label={option.label}
          description={option.description}
          checked={option.value === value}
          disabled={group.disabled}
          dimmed={false}
          invalid={group.invalid}
          autoFocus={group.autoFocus && option.value === focused}
          onChange={(checked) => {
            if (checked) onChange(option.value);
          }}
          onClickChecked={() => {
            if (!group.required) onChange('');
          }}
        />
      ))}
    </div>
  );
}

/** A checkbox group (22): several of its options, up to its maximum. */
export function CheckboxGroupControl({
  field,
  value,
  onChange,
  ...group
}: GroupProps & {
  readonly field: CheckboxGroupComponent;
  readonly value: readonly string[];
  readonly onChange: (value: readonly string[]) => void;
}) {
  const { max } = valueBounds(field);
  const full = value.length >= max;
  return (
    <div
      role="group"
      aria-labelledby={group.labelId}
      aria-describedby={group.describedBy}
      aria-invalid={group.invalid || undefined}
      data-modal-input={field.customId}
      className="flex flex-col gap-1.5"
    >
      {field.options.map((option, index) => {
        const checked = value.includes(option.value);
        return (
          <ChoiceRow
            key={option.value}
            type="checkbox"
            name={group.id}
            inputId={index === 0 ? group.id : undefined}
            value={option.value}
            label={option.label}
            description={option.description}
            checked={checked}
            disabled={group.disabled || (full && !checked)}
            dimmed={full && !checked}
            invalid={group.invalid}
            autoFocus={group.autoFocus && index === 0}
            onChange={(next) => {
              // In the options' order, whatever order they were ticked in.
              const chosen = new Set(value);
              if (next) chosen.add(option.value);
              else chosen.delete(option.value);
              onChange(field.options.map((item) => item.value).filter((item) => chosen.has(item)));
            }}
          />
        );
      })}
    </div>
  );
}

/** A checkbox (23): one row with the label's text beside the box (its own label). */
export function CheckboxControl({
  id,
  field,
  label,
  description,
  value,
  disabled,
  autoFocus,
  onChange,
}: {
  readonly id: string;
  readonly field: CheckboxComponent;
  readonly label: string;
  readonly description: string | undefined;
  readonly value: boolean;
  readonly disabled: boolean;
  readonly autoFocus: boolean;
  readonly onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex flex-col" data-modal-field={id} data-modal-input={field.customId}>
      <ChoiceRow
        type="checkbox"
        name={id}
        inputId={id}
        value="on"
        label={<span className="font-medium text-primary">{label}</span>}
        description={description}
        checked={value}
        disabled={disabled}
        dimmed={false}
        autoFocus={autoFocus}
        onChange={onChange}
      />
    </div>
  );
}

// --- File upload (19) ------------------------------------------------------------------------------

/** A file chosen in a modal: uploading, uploaded (its attachment's id) or failed (why). */
export interface ModalFile {
  readonly key: string;
  readonly name: string;
  readonly size: number;
  readonly status: 'uploading' | 'done' | 'failed';
  readonly id: string | null;
  readonly error: string | null;
}

/** Why some of the files chosen weren't taken: the type, or more than the field takes. */
export type FileNotice =
  { readonly kind: 'type' } | { readonly kind: 'many'; readonly max: number };

/**
 * The files of a modal's uploads, by `customId`: each one goes up as soon as it's chosen (to the
 * modal's channel, with that person's limits there) and its row says how it went. The modal sends
 * the ids of the ones uploaded (`fileValues`) and waits while any is still going up.
 */
export function useModalFiles(channelId: string) {
  const [files, setFiles] = useState<Readonly<Record<string, readonly ModalFile[]>>>({});
  const [notices, setNotices] = useState<Readonly<Record<string, FileNotice | null>>>({});
  const counter = useRef(0);

  const update = (customId: string, key: string, change: Partial<ModalFile>): void => {
    setFiles((before) => ({
      ...before,
      [customId]: (before[customId] ?? []).map((item) =>
        item.key === key ? { ...item, ...change } : item,
      ),
    }));
  };

  const add = (field: FileUploadComponent, chosen: readonly File[]): void => {
    const customId = field.customId;
    const { max } = valueBounds(field);
    const kept = (files[customId] ?? []).filter((item) => item.status !== 'failed');
    const fitting = chosen.filter((file) => fileMatchesTypes(file.name, field.fileTypes));
    const room = Math.max(0, max - kept.length);
    const taken = fitting.slice(0, room);
    setNotices((before) => ({
      ...before,
      [customId]:
        fitting.length < chosen.length
          ? { kind: 'type' }
          : taken.length < fitting.length
            ? { kind: 'many', max }
            : null,
    }));
    if (taken.length === 0) return;
    const added = taken.map((file): ModalFile & { readonly file: File } => {
      counter.current += 1;
      return {
        key: `file-${String(counter.current)}`,
        name: file.name,
        size: file.size,
        status: 'uploading',
        id: null,
        error: null,
        file,
      };
    });
    setFiles((before) => ({
      ...before,
      [customId]: [
        ...(before[customId] ?? []).filter((item) => item.status !== 'failed'),
        ...added.map(({ file: _file, ...item }) => item),
      ],
    }));
    for (const item of added) {
      uploadAttachment(channelId, item.file).then(
        (uploaded) => {
          update(customId, item.key, { status: 'done', id: uploaded.id });
        },
        (error: unknown) => {
          update(customId, item.key, { status: 'failed', error: attachmentError(error).text });
        },
      );
    }
  };

  const remove = (customId: string, key: string): void => {
    // What was uploaded stays an orphan, and the hourly sweep deletes it (docs/02).
    setFiles((before) => ({
      ...before,
      [customId]: (before[customId] ?? []).filter((item) => item.key !== key),
    }));
    setNotices((before) => ({ ...before, [customId]: null }));
  };

  const uploading = Object.values(files).some((list) =>
    list.some((item) => item.status === 'uploading'),
  );
  return { files, notices, add, remove, uploading };
}

/** The ids of the files uploaded, by `customId`: what the modal sends for each file upload. */
export function fileValues(
  files: Readonly<Record<string, readonly ModalFile[]>>,
): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(files).map(([customId, list]) => [
      customId,
      list.flatMap((item) => (item.status === 'done' && item.id !== null ? [item.id] : [])),
    ]),
  );
}

/** What the field lets through, in words: "Up to 3 files · images, .pdf". */
function useFileHint(field: FileUploadComponent): string {
  const { t } = useTranslation('chat');
  const { max } = valueBounds(field);
  const parts = [t('modals.files.limit', { count: max })];
  if (field.fileTypes !== undefined && field.fileTypes.length > 0) {
    const types = field.fileTypes.map((type) =>
      type === 'image' || type === 'video' || type === 'audio'
        ? t(`modals.files.group.${type}`)
        : type,
    );
    parts.push(t('modals.files.only', { types: types.join(', ') }));
  }
  return parts.join(' · ');
}

/**
 * A file upload (19): a drop zone with "Choose files" (a real file input, filtered by the field's
 * types), and below it the files chosen, each with its state and a button to take it out.
 */
export function FileUploadControl({
  id,
  labelId,
  field,
  files,
  describedBy,
  invalid,
  required,
  disabled,
  autoFocus,
  onAdd,
  onRemove,
}: {
  readonly id: string;
  /** The label's id: the button is named by it and by its own text. */
  readonly labelId: string;
  readonly field: FileUploadComponent;
  readonly files: readonly ModalFile[];
  readonly describedBy: string | undefined;
  readonly invalid: boolean;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly autoFocus: boolean;
  readonly onAdd: (files: readonly File[]) => void;
  readonly onRemove: (key: string) => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const hint = useFileHint(field);
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [over, setOver] = useState(false);
  const { max } = valueBounds(field);
  const kept = files.filter((item) => item.status !== 'failed').length;
  const full = kept >= max;

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setOver(false);
    if (disabled || full) return;
    onAdd(Array.from(event.dataTransfer.files));
  };

  return (
    <div className="flex flex-col gap-2" data-modal-input={field.customId}>
      <div
        data-modal-dropzone=""
        onDragOver={(event) => {
          if (disabled || full) return;
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => {
          setOver(false);
        }}
        onDrop={onDrop}
        className={cn(
          'flex flex-col items-center gap-2 rounded-ui border border-dashed px-4 py-4 text-center',
          'transition-colors duration-150 ease-out',
          invalid ? 'border-danger' : over ? 'border-line-strong bg-surface-hover' : 'border-line',
          'bg-surface-ground',
        )}
      >
        {/* The real file input, out of sight and out of the tab order: the button opens it. */}
        <input
          ref={input}
          type="file"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          multiple={max > 1}
          accept={fileAccept(field.fileTypes)}
          disabled={disabled || full}
          onChange={(event) => {
            const chosen = Array.from(event.target.files ?? []);
            // The same file can be chosen again after taking it out.
            event.target.value = '';
            onAdd(chosen);
          }}
        />
        <Upload aria-hidden="true" className="size-5 text-muted" />
        <p className="text-sm text-secondary">
          <button
            ref={button}
            id={id}
            type="button"
            disabled={disabled || full}
            autoFocus={autoFocus}
            aria-labelledby={`${labelId} ${id}-choose`}
            aria-describedby={[`${id}-hint`, describedBy].filter(Boolean).join(' ')}
            aria-required={required || undefined}
            aria-invalid={invalid || undefined}
            onClick={() => {
              input.current?.click();
            }}
            className="rounded-[4px] font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span id={`${id}-choose`}>
              {max > 1 ? t('modals.files.chooseMany') : t('modals.files.chooseOne')}
            </span>
          </button>
          {/* On a touch screen nothing is dragged. */}
          <span className="pointer-coarse:hidden">
            {' '}
            {max > 1 ? t('modals.files.dropMany') : t('modals.files.dropOne')}
          </span>
        </p>
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      </div>
      {files.length === 0 ? null : (
        <ul className="flex flex-col gap-1.5" aria-live="polite" data-modal-files="">
          {files.map((item) => (
            <li
              key={item.key}
              data-modal-file={item.status}
              className="flex min-h-11 items-center gap-3 rounded-ui bg-surface-raised px-3 py-1.5 shadow-raised"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-ui bg-surface-hover text-secondary">
                <FileText aria-hidden="true" className="size-4" />
              </span>
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block truncate text-sm font-medium text-primary">{item.name}</span>
                <span
                  data-tabular
                  className={cn(
                    'flex items-center gap-1 pt-0.5 text-xs',
                    item.status === 'failed' ? 'text-danger-text' : 'text-muted',
                  )}
                >
                  {item.status === 'uploading' ? (
                    <>
                      <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                      {t('modals.files.uploading')}
                    </>
                  ) : item.status === 'failed' ? (
                    <>
                      <CircleAlert aria-hidden="true" className="size-3" />
                      {item.error ?? t('attachments.error.uploadFailed')}
                    </>
                  ) : (
                    f.fileSize(item.size)
                  )}
                </span>
              </span>
              <IconButton
                label={t('attachments.remove', { name: item.name })}
                size="xs"
                disabled={disabled}
                onClick={() => {
                  onRemove(item.key);
                  button.current?.focus();
                }}
              >
                <X aria-hidden="true" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Whether a modal field is one of the four of 0.0.28 that live here. */
export function isChoiceOrFile(type: number): boolean {
  return (
    type === ComponentType.RADIO_GROUP ||
    type === ComponentType.CHECKBOX_GROUP ||
    type === ComponentType.CHECKBOX ||
    type === ComponentType.FILE_UPLOAD
  );
}

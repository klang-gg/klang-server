/**
 * Closing a report with its outcome (docs/02, reports: the outcome, duplicates, the comment and
 * the legal hold), and the legal hold itself.
 *
 * Three ways it can end, in the well of buttons: **actioned** (and how), **no violation** or
 * **duplicate of #id** (it takes the original's outcome). An appeal ends **upheld** or
 * **reversed**. Then an optional comment for whoever reported (art. 16.5 DSA), which they read
 * in "My reports", and the internal note, mandatory, which they never read.
 */
import type { AdminReport, ReportOutcome } from '@klang/shared';
import { Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { formatDate, formatDay } from '../lib/format.js';
import { routes, useReport } from '../lib/queries.js';
import { reasonLabel, reportSubject } from '../routes/reports.js';

import { Tag } from './common.js';

type Ending = 'actioned' | 'no_violation' | 'duplicate' | 'decision_upheld' | 'decision_reversed';
type Action = 'content_removed' | 'warning' | 'restriction' | 'other_action';

const SEGMENT =
  'inline-flex h-8 items-center rounded-[6px] px-3 text-sm font-medium text-secondary outline-none transition-[background-color,color] duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover aria-pressed:bg-surface-hover aria-pressed:text-primary aria-pressed:shadow-raised';
const WELL =
  'w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70';

function Segments<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  readonly value: T | null;
  readonly options: readonly { value: T; label: string }[];
  readonly onChange: (value: T) => void;
  readonly label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex w-fit flex-wrap gap-0.5 rounded-ui bg-surface-ground p-0.5 ring-1 ring-inset ring-line"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => {
            onChange(o.value);
          }}
          className={SEGMENT}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The report `#id` points to, so it's clear which one it is before closing. */
function DuplicateOf({ id }: { readonly id: string }) {
  const { t } = useTranslation(['decisions', 'reports']);
  const valid = /^\d{15,20}$/.test(id);
  const original = useReport(valid ? id : '');
  if (!valid) return null;
  if (original.isPending) return <p className="text-sm text-muted">{t('reports:report.label')}…</p>;
  if (original.error) {
    return (
      <p role="alert" className="text-sm text-danger-text">
        {t('close.duplicateNotFound')}
      </p>
    );
  }
  const r = original.data;
  return (
    <div className="flex items-center gap-3 rounded-ui bg-surface-raised px-3 py-2 shadow-raised">
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-primary">{reportSubject(r)}</p>
        <p className="flex gap-3 truncate text-xs text-muted">
          <span>{reasonLabel(r)}</span>
          <span>{formatDay(r.createdAt)}</span>
        </p>
      </div>
      <Tag tone={r.status === 'open' ? 'accent' : 'neutral'}>{t(`reports:status.${r.status}`)}</Tag>
    </div>
  );
}

function Field({
  label,
  help,
  children,
}: {
  readonly label: string;
  readonly help?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted">{label}</span>
      {children}
      {help ? <span className="text-sm text-muted text-pretty">{help}</span> : null}
    </label>
  );
}

export function ReportClosing({
  report,
  proposed,
  onCancel,
  onClosed,
}: {
  readonly report: AdminReport;
  /** What the decisions taken from this report suggest (it's almost always what was done). */
  readonly proposed: Action | null;
  readonly onCancel: () => void;
  readonly onClosed: () => void;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const appeal = report.targetType === 'appeal';
  // Until the staff touches them, they follow what the report's decisions propose: a decision
  // taken just now arrives a moment after the closing opens.
  const [endingChoice, setEnding] = useState<Ending | null>(null);
  const [actionChoice, setAction] = useState<Action | null>(null);
  const ending = endingChoice ?? (appeal || proposed === null ? null : 'actioned');
  const action = actionChoice ?? proposed;
  const [duplicateOf, setDuplicateOf] = useState('');
  const [comment, setComment] = useState('');
  const [note, setNote] = useState('');

  const outcome: ReportOutcome | null = ending === 'actioned' ? action : ending;
  const missing =
    ending === null
      ? t('close.missing.outcome')
      : ending === 'actioned' && action === null
        ? t('close.missing.action')
        : ending === 'duplicate' && !/^\d{15,20}$/.test(duplicateOf.trim())
          ? t('close.missing.duplicate')
          : note.trim().length < 3
            ? t('close.missing.note')
            : null;

  const close = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/reports/${report.id}/resolve`, {
        outcome,
        ...(ending === 'duplicate' ? { duplicateOf: duplicateOf.trim() } : {}),
        ...(comment.trim() ? { publicComment: comment.trim() } : {}),
        resolution: note.trim(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      onClosed();
    },
  });

  const reporter = report.reporter?.displayName ?? t('close.theReporter');
  return (
    <div
      data-report-closing
      className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-4 md:px-8"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && missing === null) {
          event.preventDefault();
          close.mutate();
        }
      }}
    >
      <p className="text-base font-semibold">
        {t('close.title')}
        <span className="font-normal text-muted"> {t('close.subtitle')}</span>
      </p>

      <div className="flex flex-col gap-2">
        <Segments<Ending>
          label={t('close.outcome')}
          value={ending}
          onChange={setEnding}
          options={
            appeal
              ? [
                  { value: 'decision_upheld', label: t('close.endings.decision_upheld') },
                  { value: 'decision_reversed', label: t('close.endings.decision_reversed') },
                ]
              : [
                  { value: 'actioned', label: t('close.endings.actioned') },
                  { value: 'no_violation', label: t('close.endings.no_violation') },
                  { value: 'duplicate', label: t('close.endings.duplicate') },
                ]
          }
        />
        {ending === 'actioned' ? (
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={t('close.whatWasDone')}
          >
            <span className="mr-1 text-xs font-medium text-muted">{t('close.whatWasDone')}</span>
            {(['content_removed', 'warning', 'restriction', 'other_action'] as const).map((a) => (
              <button
                key={a}
                type="button"
                aria-pressed={action === a}
                onClick={() => {
                  setAction(a);
                }}
                className="h-7 rounded-full px-3 text-sm text-secondary ring-1 ring-inset ring-line outline-none hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover aria-pressed:bg-surface-selected aria-pressed:text-primary aria-pressed:ring-line-strong"
              >
                {t(`close.actions.${a}`)}
              </button>
            ))}
          </div>
        ) : ending === 'duplicate' ? (
          <div className="flex flex-col gap-2">
            <Field label={t('close.duplicateOf')} help={t('close.duplicateHelp')}>
              <input
                value={duplicateOf}
                inputMode="numeric"
                placeholder={t('close.duplicatePlaceholder')}
                onChange={(event) => {
                  setDuplicateOf(event.target.value.replace(/[^\d]/g, ''));
                }}
                className={cn(WELL, 'h-9 py-0 font-mono text-sm')}
              />
            </Field>
            <DuplicateOf id={duplicateOf.trim()} />
          </div>
        ) : null}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label={t('close.comment', { name: reporter })}
          help={ending === 'duplicate' ? t('close.commentDuplicate') : t('close.commentHelp')}
        >
          <textarea
            value={comment}
            rows={3}
            maxLength={1000}
            disabled={ending === 'duplicate'}
            placeholder={t('close.commentPlaceholder')}
            onChange={(event) => {
              setComment(event.target.value);
            }}
            className={cn(WELL, 'disabled:opacity-50')}
          />
        </Field>
        <Field label={t('close.note')} help={t('close.noteHelp')}>
          <textarea
            autoFocus
            value={note}
            rows={3}
            maxLength={2000}
            placeholder={t('close.notePlaceholder')}
            onChange={(event) => {
              setNote(event.target.value);
            }}
            className={WELL}
          />
        </Field>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <p
          aria-live="polite"
          className={cn('min-w-0 flex-1 text-sm', close.error ? 'text-danger-text' : 'text-muted')}
        >
          {close.error ? close.error.message : (missing ?? t('close.shortcut'))}
        </p>
        <Button variant="ghost" onClick={onCancel}>
          {t('common:cancel')}
        </Button>
        <Button
          data-close-report
          disabled={missing !== null || close.isPending}
          onClick={() => {
            close.mutate();
          }}
        >
          {t('close.closeAndNext')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The legal hold (admins): keep the report, its decisions and the private evidence past their
 * deletion, because of a request. On, an amber card with until when, why and who; off, a quiet
 * line with "Hold".
 */
export function LegalHold({
  report,
  canEdit,
}: {
  readonly report: AdminReport;
  readonly canEdit: boolean;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<'hold' | 'lift' | null>(null);
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const hold = report.legalHold ?? null;
  const save = useMutation({
    mutationFn: () =>
      editing === 'lift'
        ? api.delete(`${routes.A}/reports/${report.id}/legal-hold`, { reason: reason.trim() })
        : api.put(`${routes.A}/reports/${report.id}/legal-hold`, {
            until: new Date(until).toISOString(),
            reason: reason.trim(),
          }),
    onSuccess: () => {
      setEditing(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['report', report.id] });
    },
  });

  if (!hold && !canEdit) return null;
  return (
    <section data-legal-hold={hold ? 'on' : 'off'} className="flex flex-col gap-2">
      <h2 className="text-xs font-medium text-muted">{t('hold.title')}</h2>
      {hold ? (
        <div className="flex flex-wrap items-start gap-3 rounded-card bg-warning/[0.07] p-3 ring-1 ring-inset ring-warning/40">
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-semibold text-primary">
              {t('hold.until', { date: formatDate(hold.until) })}
            </p>
            <p className="mt-0.5 text-secondary">{t('common:quoted', { text: hold.reason })}</p>
            {hold.by ? (
              <p className="mt-0.5 text-xs text-muted">
                {t('hold.by', { name: hold.by.displayName })}
              </p>
            ) : null}
          </div>
          {canEdit ? (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setUntil(hold.until.slice(0, 10));
                  setEditing('hold');
                }}
              >
                {t('hold.extend')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing('lift');
                }}
              >
                {t('hold.lift')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex items-center gap-3 rounded-card bg-surface-raised px-3 py-2.5 shadow-raised">
          <p className="min-w-0 flex-1 text-sm text-muted">{t('hold.none')}</p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setEditing('hold');
            }}
          >
            {t('hold.hold')}
          </Button>
        </div>
      )}

      <Dialog
        open={editing !== null}
        onOpenChange={(next) => {
          if (!next) setEditing(null);
        }}
      >
        <DialogContent
          title={editing === 'lift' ? t('hold.liftTitle') : t('hold.holdTitle')}
          description={editing === 'lift' ? t('hold.liftText') : t('hold.holdText')}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setEditing(null);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                variant={editing === 'lift' ? 'danger' : 'primary'}
                disabled={
                  reason.trim().length < 3 || (editing === 'hold' && until === '') || save.isPending
                }
                onClick={() => {
                  save.mutate();
                }}
              >
                {editing === 'lift' ? t('hold.liftAction') : t('hold.holdAction')}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            {editing === 'hold' ? (
              <Field label={t('hold.untilLabel')} help={t('hold.untilHelp')}>
                <input
                  type="date"
                  value={until}
                  onChange={(event) => {
                    setUntil(event.target.value);
                  }}
                  className={cn(WELL, 'h-9 w-48 py-0 [color-scheme:dark]')}
                />
              </Field>
            ) : null}
            <Field label={t('hold.reason')}>
              <textarea
                value={reason}
                rows={3}
                maxLength={500}
                placeholder={t('hold.reasonPlaceholder')}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
                className={WELL}
              />
            </Field>
            {save.error ? (
              <p role="alert" className="text-sm text-danger-text">
                {save.error.message}
              </p>
            ) : null}
            <p className="text-xs text-muted">{t('hold.logged')}</p>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
}

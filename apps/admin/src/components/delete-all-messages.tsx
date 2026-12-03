/**
 * Deleting all of an account's messages (docs/18, idea 8; admins). It's the most destructive
 * thing in the panel and it can't be undone, so the dialog first says **how many and where**
 * (`GET /users/:id/messages/summary`) and asks to type that number to confirm, like deleting
 * a server asks for its name (docs/08). It's one `content_removal` decision with a catalog
 * reason; the person gets one notice when it ends, with the real count. Not for the restricted
 * reasons: the evidence is kept one by one (docs/09).
 */
import { offeredReasons, reasonAllows, reasonEntry, type ReasonCode } from '@klang/shared';
import { Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { useMessagesSummary } from '../lib/decisions.js';
import { formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { ReasonPicker } from './decision-dialog.js';

const WELL =
  'w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70';

const CODES = offeredReasons().filter(
  (code) => reasonAllows(code, 'content_removal') && reasonEntry(code).treatment !== 'restricted',
);

export function DeleteAllMessagesDialog({
  open,
  onClose,
  userId,
  name,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly userId: string;
  readonly name: string;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const summary = useMessagesSummary(userId, open);
  const [reason, setReason] = useState<ReasonCode | null>(null);
  const [statement, setStatement] = useState('');
  const [note, setNote] = useState('');
  const [typed, setTyped] = useState('');
  const count = summary.data?.messages ?? 0;
  const confirmed = typed.replace(/[^\d]/g, '') === String(count) && count > 0;
  const missing = !reason
    ? t('dialog.missing.reason')
    : note.trim().length < 10
      ? t('dialog.missing.internalNote')
      : !confirmed
        ? t('deleteAll.missingConfirm')
        : null;

  const start = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/users/${userId}/messages/delete-all`, {
        reasonCode: reason,
        statement: statement.trim(),
        internalNote: note.trim(),
        automatedDetection: false,
        expectedCount: count,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['user', userId] });
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        size="lg"
        title={t('deleteAll.title', { name })}
        description={t('deleteAll.description')}
        footer={
          start.isSuccess ? (
            <Button variant="secondary" onClick={onClose}>
              {t('common:close')}
            </Button>
          ) : (
            <>
              <p
                aria-live="polite"
                className={cn('mr-auto text-sm', start.error ? 'text-danger-text' : 'text-muted')}
              >
                {start.error ? start.error.message : missing}
              </p>
              <Button variant="ghost" onClick={onClose}>
                {t('common:cancel')}
              </Button>
              <Button
                variant="danger"
                data-delete-all
                disabled={missing !== null || start.isPending}
                onClick={() => {
                  start.mutate();
                }}
              >
                {t('deleteAll.action', { count, n: formatNumber(count) })}
              </Button>
            </>
          )
        }
      >
        {start.isSuccess ? (
          <p role="status" className="text-base text-secondary">
            {t('deleteAll.started', { count, n: formatNumber(count), name })}
          </p>
        ) : (
          <div className="flex flex-col gap-5">
            <div
              data-messages-summary
              className="flex items-start gap-4 rounded-card bg-danger/[0.06] p-4 ring-1 ring-inset ring-danger/40"
            >
              <TriangleAlert aria-hidden="true" className="mt-1 size-5 shrink-0 text-danger-text" />
              {summary.isPending ? (
                <div aria-hidden="true" className="flex flex-1 animate-pulse flex-col gap-2">
                  <div className="h-7 w-40 rounded-ui bg-surface-hover" />
                  <div className="h-4 w-64 rounded-ui bg-surface-hover" />
                </div>
              ) : summary.data ? (
                <div className="min-w-0 flex-1">
                  <p data-tabular className="text-2xl font-semibold tracking-tight text-primary">
                    {t('deleteAll.messages', { count, n: formatNumber(count) })}
                  </p>
                  <p className="mt-0.5 text-sm text-secondary text-pretty">
                    {t('deleteAll.where', {
                      channels: formatNumber(summary.data.channels),
                      servers: t('deleteAll.servers', { count: summary.data.servers }),
                      conversations: t('deleteAll.conversations', {
                        count: summary.data.conversations,
                      }),
                    })}
                  </p>
                  {summary.data.capped ? (
                    <p className="mt-1 text-xs text-muted">{t('deleteAll.capped')}</p>
                  ) : null}
                </div>
              ) : (
                <p role="alert" className="text-sm text-danger-text">
                  {summary.error.message}
                </p>
              )}
            </div>

            <section className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted">{t('dialog.reason')}</span>
              <ReasonPicker value={reason} onChange={setReason} codes={CODES} suggested={false} />
              <p className="text-sm text-muted">{t('deleteAll.noRestricted')}</p>
            </section>

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted">
                  {t('dialog.statement', { name })}
                </span>
                <textarea
                  value={statement}
                  rows={3}
                  maxLength={1000}
                  placeholder={t('dialog.statementPlaceholder')}
                  onChange={(event) => {
                    setStatement(event.target.value);
                  }}
                  className={WELL}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted">{t('dialog.internalNote')}</span>
                <textarea
                  value={note}
                  rows={3}
                  maxLength={1000}
                  placeholder={t('dialog.internalPlaceholder')}
                  onChange={(event) => {
                    setNote(event.target.value);
                  }}
                  className={WELL}
                />
              </label>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted">
                {t('deleteAll.confirmLabel', { n: formatNumber(count) })}
              </span>
              <input
                value={typed}
                inputMode="numeric"
                autoComplete="off"
                onChange={(event) => {
                  setTyped(event.target.value);
                }}
                className={cn(WELL, 'h-10 w-48 py-0 font-mono')}
              />
              <span className="text-sm text-muted text-pretty">{t('deleteAll.howItRuns')}</span>
            </label>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

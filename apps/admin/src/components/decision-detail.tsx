/**
 * A decision in the panel: its row in an account's or a server's list, and its detail, with the
 * notice **as it was sent** (it isn't recomposed: if the templates change, this still says
 * what the person read) and its internal notes. A decision from before 0.0.22 has no notice:
 * its free text is shown, as before.
 */
import { LANGUAGE_NAMES, isLanguage, type AdminSanction } from '@klang/shared';
import { Button, DecisionNoticeView, Dialog, DialogContent } from '@klang/ui';
import { useTranslation } from 'react-i18next';

import { formatDate, timeAgo } from '../lib/format.js';

import { Tag } from './common.js';
import { TreatmentTag } from './decision-dialog.js';
import { StaffNotes } from './staff-notes.js';
import { inForce } from './user-peek.js';

/** Its state, in one tag: in force (red), lifted, ended; a warning, read or not. */
function State({ s }: { readonly s: AdminSanction }) {
  const { t } = useTranslation(['users', 'decisions']);
  if (s.revokedAt) return <Tag>{t('users:sanction.lifted')}</Tag>;
  if (s.type === 'warning') {
    return s.acknowledgedAt ? (
      <Tag tone="good">{t('users:sanction.read', { when: timeAgo(s.acknowledgedAt) })}</Tag>
    ) : (
      <Tag tone="warning">{t('users:sanction.unread')}</Tag>
    );
  }
  if (s.type === 'content_removal') return null;
  return inForce(s) ? (
    <Tag tone="bad">{t('users:sanction.inForce')}</Tag>
  ) : (
    <Tag>{t('users:sanction.expired')}</Tag>
  );
}

export function DecisionRow({
  s,
  onOpen,
}: {
  readonly s: AdminSanction;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation(['decisions', 'reports']);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        data-decision-row={s.type}
        className="flex w-full items-start gap-3 px-4 py-3 text-left outline-none transition-colors duration-150 hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
      >
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-semibold">{t(`reports:sanctions.${s.type}`)}</span>
            <State s={s} />
            {s.treatment ? <TreatmentTag treatment={s.treatment} /> : null}
            {s.appealed ? <Tag tone="accent">{t('decisions.appealed')}</Tag> : null}
          </p>
          <p className="mt-0.5 truncate text-sm text-secondary">
            {s.reasonCode ? t(`reasons.${s.reasonCode}.name`) : s.reason}
          </p>
          <p data-tabular className="mt-0.5 text-xs text-muted">
            {s.expiresAt
              ? t('decisions.fromUntil', {
                  from: formatDate(s.createdAt),
                  to: formatDate(s.expiresAt),
                })
              : formatDate(s.createdAt)}
            {s.createdBy ? ` ${t('decisions.by', { name: s.createdBy.displayName })}` : ''}
          </p>
        </div>
      </button>
    </li>
  );
}

export function DecisionDetail({
  decision,
  onClose,
  onLift,
  lifting,
}: {
  readonly decision: AdminSanction | null;
  readonly onClose: () => void;
  readonly onLift: (id: string) => void;
  readonly lifting: boolean;
}) {
  const { t } = useTranslation(['decisions', 'reports', 'common']);
  const s = decision;
  const canLift =
    s !== null && s.revokedAt === null && (inForce(s) || s.type === 'content_removal');
  return (
    <Dialog
      open={s !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        size="lg"
        title={s ? t(`reports:sanctions.${s.type}`) : ''}
        description={
          s
            ? s.reasonCode
              ? t('decisions.detailDescription', {
                  reason: t(`reasons.${s.reasonCode}.name`),
                  date: formatDate(s.createdAt),
                })
              : t('decisions.legacyDescription', { date: formatDate(s.createdAt) })
            : ''
        }
        footer={
          <>
            {canLift ? (
              <Button
                variant="secondary"
                disabled={lifting}
                onClick={() => {
                  onLift(s.id);
                }}
              >
                {t('decisions.lift')}
              </Button>
            ) : null}
            <Button variant="ghost" onClick={onClose}>
              {t('common:close')}
            </Button>
          </>
        }
      >
        {s ? (
          <div className="flex flex-col gap-6">
            <section className="flex flex-col gap-2">
              <h2 className="text-xs font-medium text-muted">
                {s.notice
                  ? t('decisions.asSent', {
                      language: isLanguage(s.notice.locale)
                        ? LANGUAGE_NAMES[s.notice.locale]
                        : s.notice.locale,
                    })
                  : t('decisions.legacy')}
              </h2>
              <div className="rounded-card bg-surface-base p-5 ring-1 ring-inset ring-line">
                {s.notice ? (
                  <DecisionNoticeView
                    notice={s.notice}
                    size="sm"
                    statementLabel={t('notice.statement')}
                  />
                ) : (
                  <p className="whitespace-pre-wrap text-base">{s.reason}</p>
                )}
              </div>
            </section>
            <StaffNotes targetType="decision" targetId={s.id} />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

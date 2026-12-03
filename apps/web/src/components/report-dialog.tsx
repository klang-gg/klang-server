/**
 * Report a message, a person or a server (phase 6, docs/07).
 *
 * A single dialog for everything, mounted once in the shell: `reportar()` opens it from
 * anywhere (a message's menu, a profile, the server menu) without passing anything through
 * props. When reporting someone, it also offers to block them, checked from the start if the
 * reason is harassment: that's what's almost always wanted in that case.
 */
import { REPORT_REASONS, type CreateReport, type ReportReason } from '@klang/shared';
import { Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation } from '@tanstack/react-query';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError, api } from '../lib/api.js';
import { selectRelationships, useGatewayStore } from '../lib/gateway-store.js';
import {
  stopReport,
  usePlatformModeration,
  type ReportTarget,
  useFeatureLimit,
} from '../lib/platform-moderation.js';

import { LimitHere } from './decision-notice.js';

/** Who could be blocked when reporting: the message's author or the person. */
function blockTarget(target: ReportTarget): { id: string; displayName: string } | null {
  if (target.targetType === 'message') return target.author;
  if (target.targetType === 'user') return { id: target.userId, displayName: target.displayName };
  // A bot's application: blocking it is blocking its bot, whose id is the application's.
  if (target.targetType === 'application') {
    return { id: target.applicationId, displayName: target.displayName };
  }
  return null;
}

function ReportForm({ target }: { readonly target: ReportTarget }) {
  const { t } = useTranslation(['moderation', 'common']);
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [comment, setComment] = useState('');
  // Until the checkbox is touched, it follows the reason; as soon as it's touched, it rules.
  const [blockChoice, setBlockChoice] = useState<boolean | null>(null);
  const relationships = useGatewayStore(selectRelationships);
  const reportsLimited = useFeatureLimit('reports', Date.now()) !== null;

  const person = blockTarget(target);
  const alreadyBlocked =
    person !== null && relationships.some((r) => r.user.id === person.id && r.type === 'blocked');
  const block = person !== null && !alreadyBlocked && (blockChoice ?? reason === 'harassment');

  const send = useMutation({
    // Blocking goes as a variable: when blocking, the relationship changes and the checkbox
    // is recomputed; the "you've blocked" shown afterwards has to say what was asked for.
    mutationFn: (withBlock: boolean) => {
      const base = { reason: reason ?? 'other', comment: comment.trim(), block: withBlock };
      const body: CreateReport =
        target.targetType === 'message'
          ? { targetType: 'message', messageId: target.messageId, ...base }
          : target.targetType === 'user'
            ? { targetType: 'user', userId: target.userId, ...base }
            : target.targetType === 'application'
              ? { targetType: 'application', applicationId: target.applicationId, ...base }
              : { targetType: 'guild', guildId: target.guildId, ...base };
      return api.post('/api/v1/reports', body);
    },
  });

  if (send.isSuccess) {
    return (
      <div className="flex flex-col gap-4 text-base text-secondary">
        <p>{t('report.thanks')}</p>
        {send.variables && person ? (
          <p>
            <SafeTrans
              t={t}
              i18nKey="report.youBlocked"
              values={{ name: person.displayName }}
              components={{ strong: <strong className="text-primary" /> }}
            />
          </p>
        ) : null}
        <Button className="self-end" onClick={stopReport}>
          {t('report.done')}
        </Button>
      </div>
    );
  }

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (reason) send.mutate(block);
  };

  // With reporting limited (docs/02, limiting features), why and until when, instead of a form
  // the API would refuse.
  if (reportsLimited) return <LimitHere kind="reports" />;

  return (
    <form
      onSubmit={submit}
      aria-label={t(`report.title.${target.targetType}`)}
      className="flex flex-col gap-5"
    >
      <fieldset className="flex flex-col gap-1.5">
        <legend className="pb-1.5 text-sm font-medium text-secondary">
          {t('report.whatsGoingOn')}
        </legend>
        {REPORT_REASONS.map((value) => (
          <label
            key={value}
            className={cn(
              'relative flex cursor-pointer items-center gap-3 rounded-card px-3 py-2 ring-1 ring-inset transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
              reason === value
                ? 'bg-surface-selected ring-accent'
                : 'ring-line hover:bg-surface-raised',
            )}
          >
            <input
              type="radio"
              name="reason"
              className="sr-only"
              checked={reason === value}
              onChange={() => {
                setReason(value);
              }}
            />
            <span className="text-base">{t(`reasons.${value}`)}</span>
          </label>
        ))}
      </fieldset>

      <label className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-secondary">{t('report.anythingElse')}</span>
        <textarea
          value={comment}
          maxLength={1000}
          rows={3}
          placeholder={t('report.anythingElsePlaceholder')}
          onChange={(event) => {
            setComment(event.target.value);
          }}
          className="resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-hover sm:text-base"
        />
      </label>

      {person && !alreadyBlocked ? (
        <label className="flex cursor-pointer items-start gap-3 text-base">
          <input
            type="checkbox"
            checked={block}
            onChange={(event) => {
              setBlockChoice(event.target.checked);
            }}
            className="mt-1 size-4 shrink-0 cursor-pointer accent-accent"
          />
          <span>
            <SafeTrans
              t={t}
              i18nKey="report.alsoBlock"
              values={{ name: person.displayName }}
              components={{ strong: <strong /> }}
            />
            <span className="block text-sm text-muted">{t('report.blockExplanation')}</span>
          </span>
        </label>
      ) : null}

      {send.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {send.error instanceof ApiRequestError ? send.error.message : t('report.failed')}
        </p>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={stopReport}>
          {t('common:actions.cancel')}
        </Button>
        <Button type="submit" variant="danger" disabled={reason === null || send.isPending}>
          {t('report.send')}
        </Button>
      </div>
    </form>
  );
}

export function ReportDialog() {
  const { t } = useTranslation('moderation');
  const target = usePlatformModeration((s) => s.reporting);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open: boolean) => {
        if (!open) stopReport();
      }}
    >
      {target ? (
        <DialogContent title={t(`report.title.${target.targetType}`)} size="sm">
          {/* The key rebuilds the form with each new thing being reported. */}
          <ReportForm
            key={
              target.targetType === 'message'
                ? target.messageId
                : target.targetType === 'user'
                  ? target.userId
                  : target.targetType === 'application'
                    ? target.applicationId
                    : target.guildId
            }
            target={target}
          />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

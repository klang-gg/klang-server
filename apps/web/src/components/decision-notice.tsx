/**
 * What the person sees of a staff decision from 0.0.22 (docs/18, what the person sees): the
 * notice the API composed in their language, painted as it is (`DecisionNoticeView`, the same
 * the staff saw in the panel's preview), with the appeal under it.
 *
 * - **The full screen** of a suspension or a ban (components/sanction.tsx) and the warning
 *   that takes the app until it's confirmed use it inside their own frames.
 * - **The dialog** is for the rest: removed content, a feature limit, your server's suspension.
 *   They don't stop you, so it's lighter: no red, the shape of what happened in a neutral chip.
 *   It opens from the inbox, from Settings › Account and from the "View the decision" of a
 *   limit explained in place.
 * - **The restricted variant** is the same with fewer parts: the API leaves out the facts and
 *   the note, and the rule is the terms as a whole. Nothing here tells them apart.
 */
import type { DecisionNotice, DecisionType, FeatureLimit } from '@klang/shared';
import {
  Button,
  DecisionNoticeView,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  IconButton,
  cn,
} from '@klang/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  BotOff,
  Clock,
  MessageSquareX,
  ServerOff,
  ShieldAlert,
  TriangleAlert,
  UserRoundX,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError, api } from '../lib/api.js';
import { useNow } from '../lib/games.js';
import {
  closeDecision,
  showDecision,
  useFeatureLimit,
  usePlatformModeration,
} from '../lib/platform-moderation.js';

const ICONS: Record<DecisionType, LucideIcon> = {
  warning: TriangleAlert,
  content_removal: MessageSquareX,
  feature_limit: UserRoundX,
  suspension: ShieldAlert,
  ban: Ban,
  guild_suspension: ServerOff,
  application_suspension: BotOff,
};

/** The shape of what happened, in its chip: red only for what stops you from using Klang. */
export function DecisionIcon({
  type,
  size = 'md',
}: {
  readonly type: DecisionType;
  readonly size?: 'sm' | 'md';
}) {
  const Icon = ICONS[type];
  const serious = type === 'suspension' || type === 'ban';
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center rounded-card',
        size === 'sm' ? 'size-9' : 'size-11',
        serious
          ? 'bg-danger/15 text-danger-text ring-1 ring-inset ring-danger/40'
          : 'bg-surface-raised text-secondary shadow-raised',
      )}
    >
      <Icon className={size === 'sm' ? 'size-4' : 'size-5'} />
    </span>
  );
}

/** Appealing, once, from the notice (`POST /users/@me/decisions/:id/appeal`). */
export function AppealForm({
  decisionId,
  appealed,
  path = `/api/v1/users/@me/decisions/${decisionId}/appeal`,
}: {
  readonly decisionId: string;
  readonly appealed: boolean;
  /** Where it's sent: the full screen of a sanction still uses its own route as a fallback. */
  readonly path?: string;
}) {
  const { t } = useTranslation('moderation');
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const appeal = useMutation({
    mutationFn: () => api.post(path, { text: text.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['my-decisions'] });
    },
  });

  if (appealed || appeal.isSuccess) {
    return (
      <p data-appealed className="rounded-ui bg-surface-raised px-3 py-2.5 text-sm text-secondary">
        {t('appeal.appealed')}
      </p>
    );
  }

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    appeal.mutate();
  };
  return (
    <form onSubmit={submit} aria-label={t('appeal.form')} className="flex flex-col gap-2">
      {/* The notice already says how to appeal: the box doesn't repeat it, it's named for the
          screen reader. */}
      <textarea
        value={text}
        maxLength={2000}
        rows={3}
        aria-label={t('appeal.question')}
        placeholder={t('appeal.placeholder')}
        onChange={(event) => {
          setText(event.target.value);
        }}
        className="resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-hover sm:text-base"
      />
      {appeal.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {appeal.error instanceof ApiRequestError ? appeal.error.message : t('appeal.failed')}
        </p>
      ) : null}
      <Button
        type="submit"
        variant="secondary"
        className="self-end"
        disabled={text.trim().length < 10 || appeal.isPending}
      >
        {t('appeal.send')}
      </Button>
    </form>
  );
}

/** The notice and its appeal, for whichever frame contains it. */
export function DecisionNoticeBody({
  decision,
  titleId,
}: {
  readonly decision: DecisionNotice;
  readonly titleId?: string;
}) {
  const { t } = useTranslation('decisions');
  if (!decision.notice) return null;
  return (
    <DecisionNoticeView
      notice={decision.notice}
      titleId={titleId}
      statementLabel={t('notice.statement')}
      withAppeal={!decision.revokedAt}
      appealSlot={
        decision.revokedAt ? null : (
          <AppealForm decisionId={decision.id} appealed={decision.appealed} />
        )
      }
    />
  );
}

/**
 * The lighter notice, in a dialog over whatever you're doing. Escape or the X close it: it
 * stops nothing, and it's still in Settings › Account › Staff decisions.
 */
export function DecisionNoticeDialog() {
  const { t } = useTranslation('decisions');
  const open = usePlatformModeration((s) => s.openDecision);
  const id = typeof open === 'string' ? open : null;
  const fetched = useQuery({
    queryKey: ['my-decision', id],
    enabled: id !== null,
    queryFn: () => api.get<DecisionNotice>(`/api/v1/users/@me/decisions/${id ?? ''}`),
  });
  const decision = typeof open === 'string' ? fetched.data : open;

  return (
    <Dialog
      open={open !== null}
      onOpenChange={(next) => {
        if (!next) closeDecision();
      }}
    >
      <DialogContent bare size="lg" className="max-sm:max-h-[calc(100dvh-1rem)]">
        <div data-decision-dialog className="flex min-h-0 flex-col">
          <header className="flex shrink-0 items-center gap-3 px-6 pb-2 pt-5">
            {decision ? <DecisionIcon type={decision.type} size="sm" /> : null}
            <DialogTitle className="min-w-0 flex-1 text-sm font-medium text-muted">
              {t('notice.from')}
            </DialogTitle>
            <DialogClose asChild>
              <IconButton tooltip={false} label={t('notice.close')} size="sm" className="-mr-2">
                <X aria-hidden="true" />
              </IconButton>
            </DialogClose>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-2">
            {decision ? (
              decision.notice ? (
                <DecisionNoticeBody decision={decision} />
              ) : (
                <p className="text-base">{decision.reason}</p>
              )
            ) : fetched.error ? (
              <p role="alert" className="text-sm text-danger-text">
                {t('notice.failed')}
              </p>
            ) : (
              <div aria-hidden="true" className="flex animate-pulse flex-col gap-3">
                <div className="h-7 w-2/3 rounded-ui bg-surface-raised" />
                <div className="h-4 w-full rounded-ui bg-surface-raised" />
                <div className="h-28 w-full rounded-card bg-surface-raised" />
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Instead of what a limit takes away (the composer of a DM, the field to add a friend): what
 * you can't do, until when and the way to the decision. The same box as a timeout's, with the
 * same amber clock: it's something that ends. The API decides anyway; this explains it.
 */
export function FeatureLimitNotice({
  limit,
  text,
  className,
}: {
  readonly limit: FeatureLimit;
  /** The sentence, with the date already in it. */
  readonly text: string;
  readonly className?: string | undefined;
}) {
  const { t } = useTranslation('decisions');
  return (
    <div
      data-feature-limited={limit.kind}
      data-still-icons
      className={cn(
        'flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 rounded-card bg-surface-raised px-4 py-2 text-base text-secondary shadow-raised',
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <Clock aria-hidden="true" className="size-4 shrink-0 text-warning" />
        <span className="min-w-0 text-pretty">{text}</span>
      </span>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          showDecision(limit.decision);
        }}
      >
        {t('limits.view')}
      </Button>
    </div>
  );
}

/** "2 December", or with the year if it isn't this one: how a limit's end reads in a sentence. */
export function useLimitDate(): (iso: string) => string {
  const f = useFormatter();
  return (iso) => {
    const date = new Date(iso);
    return f.date(date, {
      day: 'numeric',
      month: 'long',
      ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
    });
  };
}

/**
 * Where something a limit takes away is offered (buying a plan, a tier or the pass; reporting),
 * the limit said in place, or nothing. The buttons stay: the API decides, and says it too.
 */
export function LimitHere({
  kind,
  className,
}: {
  readonly kind: 'purchases' | 'reports';
  readonly className?: string;
}) {
  const { t } = useTranslation('decisions');
  const now = useNow();
  const limit = useFeatureLimit(kind, now);
  const limitDate = useLimitDate();
  if (!limit) return null;
  return (
    <FeatureLimitNotice
      limit={limit}
      className={className}
      text={
        kind === 'purchases'
          ? t('limits.purchases.here', { date: limitDate(limit.until) })
          : t('limits.reports.here', { date: limitDate(limit.until) })
      }
    />
  );
}

/**
 * Settings › Account › Staff decisions (docs/18, decided on 2 November, point 3): everything
 * the Klang team has decided about your account, with the notice as it was given, for when the
 * inbox has already let it go (90 days). Each row opens the same dialog as the inbox, with the
 * appeal; newest first, by pages of 20 (`GET /users/@me/decisions`).
 *
 * A row says what happened (the notice's title), when, and its state in one quiet tag: in force
 * until a date, ended, lifted or appealed. No red here: it's a record, not an alarm.
 */
import type { DecisionNotice } from '@klang/shared';
import { Button } from '@klang/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { api } from '../lib/api.js';
import { showDecision } from '../lib/platform-moderation.js';

import { DecisionIcon, useLimitDate } from './decision-notice.js';

interface DecisionsPage {
  readonly items: readonly DecisionNotice[];
  readonly next: string | null;
}

function State({ d }: { readonly d: DecisionNotice }) {
  const { t } = useTranslation('decisions');
  const limitDate = useLimitDate();
  const text = d.revokedAt
    ? t('settings.lifted')
    : d.expiresAt && Date.parse(d.expiresAt) > Date.now()
      ? t('settings.inForceUntil', { date: limitDate(d.expiresAt) })
      : d.expiresAt
        ? t('settings.ended')
        : d.type === 'ban' || d.type === 'application_suspension'
          ? t('settings.inForce')
          : null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {d.appealed && !d.revokedAt ? (
        <span className="inline-flex h-5 items-center rounded-full px-2 text-2xs font-semibold text-secondary ring-1 ring-inset ring-line">
          {t('settings.appealed')}
        </span>
      ) : null}
      {text ? (
        <span className="inline-flex h-5 items-center rounded-full bg-surface-hover px-2 text-2xs font-semibold text-secondary">
          {text}
        </span>
      ) : null}
    </span>
  );
}

export function StaffDecisions() {
  const { t } = useTranslation('decisions');
  const f = useFormatter();
  const decisions = useInfiniteQuery({
    queryKey: ['my-decisions'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<DecisionsPage>(
        `/api/v1/users/@me/decisions${pageParam ? `?before=${pageParam}` : ''}`,
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const rows = decisions.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <section data-setting="decisions" data-staff-decisions className="flex flex-col gap-3 pt-8">
      <div className="flex flex-col gap-0.5">
        <h4 className="text-lg font-semibold">{t('settings.title')}</h4>
        <p className="text-sm text-muted text-pretty">{t('settings.description')}</p>
      </div>
      {decisions.isPending ? (
        <div aria-hidden="true" className="flex flex-col gap-2">
          {[0, 1].map((i) => (
            <div key={i} className="h-14 animate-pulse rounded-card bg-surface-raised" />
          ))}
        </div>
      ) : decisions.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {t('notice.failed')}
        </p>
      ) : rows.length === 0 ? (
        <p className="rounded-card px-4 py-5 text-sm text-muted ring-1 ring-inset ring-line">
          {t('settings.empty')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
          {rows.map((d) => (
            <li key={d.id}>
              <button
                type="button"
                data-decision-row={d.type}
                onClick={() => {
                  showDecision(d);
                }}
                className="flex min-h-14 w-full items-center gap-3 px-3 py-2 text-left outline-none transition-colors duration-150 hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
              >
                <DecisionIcon type={d.type} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-base font-medium text-primary">
                    {d.notice?.title ?? t(`types.${d.type}`)}
                  </span>
                  {/* The date and the state on one line under the title: in a narrow window the
                      title keeps the width. */}
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span data-tabular className="text-sm text-muted">
                      {f.date(d.createdAt, { day: 'numeric', month: 'long', year: 'numeric' })}
                    </span>
                    <State d={d} />
                  </span>
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted max-sm:hidden"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
      {decisions.hasNextPage ? (
        <Button
          variant="secondary"
          size="sm"
          className="self-center"
          disabled={decisions.isFetchingNextPage}
          onClick={() => {
            void decisions.fetchNextPage();
          }}
        >
          {t('settings.more')}
        </Button>
      ) : null}
    </section>
  );
}

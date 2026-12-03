/**
 * The reports inbox: the queue on the left and the open report on the right, without
 * changing page. Open ones by severity (child abuse and illegal content at the top);
 * resolved and dismissed ones, from last to first.
 *
 * The `status` search parameter is part of the URL: it keeps its name.
 */
import type { AdminReportRow, ReportStatus } from '@klang/shared';
import { cn } from '@klang/ui';
import {
  Link,
  Navigate,
  Outlet,
  useMatchRoute,
  useNavigate,
  useSearch,
} from '@tanstack/react-router';
import { Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Loading, LoadError, LoadMore } from '../components/common.js';
import { translate } from '../i18n/index.js';
import { formatNumber, timeAgo } from '../lib/format.js';
import { useReports } from '../lib/queries.js';
import { useWideScreen } from '../lib/screen.js';

/** The severity's colour: red the urgent, amber harassment, grey the rest. */
export function reasonTone(priority: number) {
  return priority <= 1 ? 'bad' : priority === 2 ? 'warning' : 'neutral';
}

const BAR = { bad: 'bg-danger', warning: 'bg-warning', neutral: 'bg-line' } as const;
const TEXT = {
  bad: 'text-danger-text',
  warning: 'text-warning',
  neutral: 'text-secondary',
} as const;

/**
 * What it's about, in one sentence: "Message from Beto", "Beto’s appeal". Called while
 * rendering components that translate, so it's in the language they paint in.
 */
export function reportSubject(r: AdminReportRow): string {
  const name = r.target?.displayName ?? translate('reports:subject.someone');
  return translate(`reports:subject.${r.targetType}`, { name });
}

export function reasonLabel(r: AdminReportRow): string {
  return r.targetType === 'appeal'
    ? translate('reports:reasons.appeal')
    : translate(`reports:reasons.${r.reason}`);
}

const TABS: readonly ReportStatus[] = ['open', 'resolved', 'dismissed'];

function QueueRow({
  r,
  active,
  status,
}: {
  readonly r: AdminReportRow;
  readonly active: boolean;
  readonly status: ReportStatus;
}) {
  const { t } = useTranslation(['reports', 'common']);
  const tone = reasonTone(r.priority);
  return (
    <li>
      <Link
        to="/reports/$id"
        params={{ id: r.id }}
        search={{ status: status }}
        aria-current={active ? 'true' : undefined}
        className={cn(
          'relative flex flex-col gap-0.5 rounded-ui py-2.5 pl-4 pr-3 transition-colors duration-150 hover:bg-surface-hover',
          active && 'bg-surface-selected hover:bg-surface-selected',
        )}
      >
        <span
          aria-hidden="true"
          className={cn('absolute bottom-2.5 left-1.5 top-2.5 w-[3px] rounded-full', BAR[tone])}
        />
        <span className="flex items-baseline gap-2">
          <span className={cn('min-w-0 flex-1 truncate text-xs font-semibold', TEXT[tone])}>
            {reasonLabel(r)}
          </span>
          <span className="shrink-0 text-2xs text-muted">{timeAgo(r.createdAt)}</span>
        </span>
        <span className="truncate text-sm font-medium text-primary">{reportSubject(r)}</span>
        <span className="truncate text-xs text-muted">
          {r.comment === ''
            ? t('queue.reportedBy', { name: r.reporter?.displayName ?? t('subject.someone') })
            : t('common:quoted', { text: r.comment })}
        </span>
      </Link>
    </li>
  );
}

export function Reports() {
  const { t } = useTranslation('reports');
  const { status: status = 'open' } = useSearch({ from: '/panel/reports' });
  const navigate = useNavigate();
  const matchRoute = useMatchRoute();
  const open = matchRoute({ to: '/reports/$id' });
  const openId = open === false ? null : open.id;
  const reports = useReports(status);
  const rows = reports.data?.pages.flatMap((p) => p.items) ?? [];
  // The open queue comes capped (the 200 most urgent): how many there are is its `total`,
  // the same count as the sidebar badge and the summary.
  const total = reports.data?.pages[0]?.total ?? rows.length;
  // On mobile both columns don't fit: `/reports` is the queue and `/reports/$id`, the
  // report, each full width.
  const wide = useWideScreen();
  const withQueue = wide || openId === null;
  const withReport = wide || openId !== null;

  return (
    <div className="flex h-full min-h-0">
      {withQueue ? (
        <section
          aria-label={t('queue.label')}
          className="flex w-full min-w-0 flex-col md:w-[22rem] md:shrink-0 md:border-r md:border-line"
        >
          <header className="flex flex-col gap-3 px-4 pb-3 pt-5">
            <h1 className="text-xl font-semibold tracking-tight">{t('queue.title')}</h1>
            <div
              role="tablist"
              aria-label={t('queue.statusLabel')}
              className="flex flex-wrap gap-1"
            >
              {TABS.map((value) => (
                <button
                  key={value}
                  role="tab"
                  type="button"
                  aria-selected={status === value}
                  onClick={() => {
                    void navigate({ to: '/reports', search: { status: value } });
                  }}
                  className="h-10 rounded-full px-3 text-sm font-medium md:h-7 text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
                >
                  {t(`queue.tabs.${value}`)}
                  {value === 'open' && status === 'open' && total > 0 ? (
                    <span data-tabular className="ml-1.5 text-muted">
                      {formatNumber(total)}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {reports.isPending ? (
              <Loading />
            ) : reports.error ? (
              <LoadError error={reports.error} />
            ) : rows.length === 0 ? (
              <p className="px-3 py-10 text-center text-sm text-muted">
                {status === 'open' ? t('queue.nothingPending') : t('queue.nothingHere')}
              </p>
            ) : (
              <ul aria-label={t('queue.title')} className="flex flex-col gap-0.5">
                {rows.map((r) => (
                  <QueueRow key={r.id} r={r} active={r.id === openId} status={status} />
                ))}
              </ul>
            )}
            {status === 'open' && total > rows.length ? (
              <p className="px-3 py-3 text-center text-xs text-muted text-pretty">
                {t('queue.capped', {
                  shown: formatNumber(rows.length),
                  total: formatNumber(total),
                })}
              </p>
            ) : null}
            <LoadMore
              hasMore={reports.hasNextPage}
              loading={reports.isFetchingNextPage}
              onLoad={() => {
                void reports.fetchNextPage();
              }}
            />
          </div>
        </section>
      ) : null}

      {withReport ? (
        <div className="min-w-0 flex-1">
          <Outlet />
        </div>
      ) : null}
    </div>
  );
}

/** With none chosen: the first in the queue opens; if there's none, it says so. */
export function NoReportSelected() {
  const { t } = useTranslation(['reports', 'common']);
  const { status: status = 'open' } = useSearch({ from: '/panel/reports' });
  const reports = useReports(status);
  const wide = useWideScreen();
  const first = reports.data?.pages[0]?.items[0];
  // On mobile, `/reports` is the queue: it doesn't jump to the first one.
  if (!wide) return null;
  if (first) {
    return (
      <Navigate to="/reports/$id" params={{ id: first.id }} search={{ status: status }} replace />
    );
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
      <Inbox aria-hidden="true" className="size-10 text-muted" />
      <p className="text-base font-medium">
        {reports.isPending
          ? t('common:loading')
          : status === 'open'
            ? t('queue.allDone')
            : t('queue.nothingHereTitle')}
      </p>
      {status === 'open' && !reports.isPending ? (
        <p className="text-sm text-muted">{t('queue.allDoneText')}</p>
      ) : null}
    </div>
  );
}

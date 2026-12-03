/**
 * The overview: how the platform is right now and what needs attention.
 *
 * Each figure leads to its list (who's online, who's in voice, the queue). Below, the most
 * urgent of the queue and who's online, without having to go looking for it.
 */
import { Avatar, Button, cn } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { PageHeader, Loading, PresenceNow, LoadError } from '../components/common.js';
import { timeAgo, formatNumber } from '../lib/format.js';
import { useReports, useOverview, useUsers } from '../lib/queries.js';

import { reasonLabel, reportSubject, reasonTone } from './reports.js';

function StatCard({
  label,
  value,
  detail,
  alert = false,
  children,
}: {
  readonly label: string;
  readonly value: number;
  readonly detail?: string;
  readonly alert?: boolean;
  /** The link that wraps it, if it leads somewhere. */
  readonly children?: (content: ReactNode, cls: string) => ReactNode;
}) {
  const content = (
    <>
      <span className="flex items-center justify-between gap-2 text-xs font-medium text-muted">
        {label}
        {children ? <ChevronRight aria-hidden="true" className="size-4" /> : null}
      </span>
      <span
        data-tabular
        className={cn(
          'mt-1 block text-2xl font-semibold tracking-tight sm:text-3xl',
          alert && 'text-danger-text',
        )}
      >
        {formatNumber(value)}
      </span>
      {detail ? <span className="mt-1 block text-xs text-secondary">{detail}</span> : null}
    </>
  );
  const cls = cn(
    'block rounded-card bg-surface-raised p-4 shadow-raised',
    children && 'transition-colors duration-150 hover:bg-surface-hover',
    alert && 'ring-1 ring-inset ring-danger/40',
  );
  return children ? children(content, cls) : <div className={cls}>{content}</div>;
}

function Card({
  heading,
  link,
  children,
}: {
  readonly heading: string;
  readonly link: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex flex-col rounded-card bg-surface-raised shadow-raised">
      <header className="flex items-center justify-between border-b border-line px-4 py-3">
        <h2 className="text-sm font-semibold">{heading}</h2>
        {link}
      </header>
      {children}
    </section>
  );
}

export function Overview() {
  const { t } = useTranslation();
  const overview = useOverview();
  const queue = useReports('open');
  const online = useUsers('', 'online');
  const r = overview.data;
  const urgent = queue.data?.pages[0]?.items.slice(0, 5) ?? [];
  const onlineNow = online.data?.pages[0]?.items.slice(0, 8) ?? [];

  return (
    <>
      <PageHeader
        title={t('nav.overview')}
        description={t('overview.description')}
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void Promise.all([overview.refetch(), queue.refetch(), online.refetch()]);
            }}
          >
            <RefreshCw aria-hidden="true" />
            {t('overview.refresh')}
          </Button>
        }
      />
      {overview.isPending ? (
        <Loading />
      ) : overview.error ? (
        <LoadError error={overview.error} />
      ) : r ? (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              label={t('overview.openReports')}
              value={r.openReports}
              alert={r.openReports > 0}
            >
              {(content, cls) => (
                <Link to="/reports" className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard
              label={t('overview.onlineNow')}
              value={r.online}
              detail={t('overview.onlineDetail')}
            >
              {(content, cls) => (
                <Link to="/users" search={{ filter: 'online' }} className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard
              label={t('overview.inVoiceNow')}
              value={r.inVoice}
              detail={t('overview.inVoiceDetail')}
            >
              {(content, cls) => (
                <Link to="/users" search={{ filter: 'voice' }} className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard label={t('overview.activeSanctions')} value={r.activeSanctions}>
              {(content, cls) => (
                <Link to="/users" search={{ filter: 'sanctioned' }} className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard
              label={t('nav.users')}
              value={r.users.total}
              detail={t('overview.usersDetail', {
                registered: formatNumber(r.users.registered),
                today: formatNumber(r.users.new24h),
              })}
            >
              {(content, cls) => (
                <Link to="/users" className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard label={t('nav.servers')} value={r.servers}>
              {(content, cls) => (
                <Link to="/servers" className={cls}>
                  {content}
                </Link>
              )}
            </StatCard>
            <StatCard
              label={t('overview.messages')}
              value={r.messages24h}
              detail={t('overview.messagesDetail')}
            />
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            <Card
              heading={t('overview.toHandle')}
              link={
                <Link
                  to="/reports"
                  className="text-sm font-medium text-accent-text hover:underline"
                >
                  {t('overview.openQueue')}
                </Link>
              }
            >
              {urgent.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted">
                  {t('overview.nothingPending')}
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-line">
                  {urgent.map((x) => {
                    const tone = reasonTone(x.priority);
                    return (
                      <li key={x.id}>
                        <Link
                          to="/reports/$id"
                          params={{ id: x.id }}
                          search={{ status: 'open' }}
                          className="flex items-center gap-3 px-4 py-2.5 hover:bg-surface-hover"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'h-8 w-[3px] shrink-0 rounded-full',
                              tone === 'bad'
                                ? 'bg-danger'
                                : tone === 'warning'
                                  ? 'bg-warning'
                                  : 'bg-line',
                            )}
                          />
                          <span className="min-w-0 flex-1 leading-tight">
                            <span className="block truncate text-sm font-medium">
                              {reportSubject(x)}
                            </span>
                            <span className="block truncate text-xs text-muted">
                              {reasonLabel(x)}
                            </span>
                          </span>
                          <span className="shrink-0 text-xs text-muted">
                            {timeAgo(x.createdAt)}
                          </span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>

            <Card
              heading={t('overview.onlineNow')}
              link={
                <Link
                  to="/users"
                  search={{ filter: 'online' }}
                  className="text-sm font-medium text-accent-text hover:underline"
                >
                  {t('overview.seeAll')}
                </Link>
              }
            >
              {onlineNow.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted">
                  {t('overview.nobodyOnline')}
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-line">
                  {onlineNow.map((u) => (
                    <li key={u.id}>
                      <Link
                        to="/users/$id"
                        params={{ id: u.id }}
                        className="flex items-center gap-3 px-4 py-2 hover:bg-surface-hover"
                      >
                        <Avatar size="sm" name={u.displayName} src={u.avatarUrl} />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium">
                          {u.displayName}
                          <span className="ml-1.5 font-normal text-muted">@{u.username}</span>
                        </span>
                        <PresenceNow status={u.status} inVoice={u.inVoiceNow} />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </>
      ) : null}
    </>
  );
}

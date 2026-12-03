/**
 * Bots' applications in the panel's pages (Klang 0.0.25, U9): the BOT tag, an application's
 * state, a bot account's application (on its page: what it is, whose and where) and an
 * account's own applications (its Applications tab). The application's own page is
 * routes/application.tsx.
 */
import type { AdminApplication } from '@klang/shared';
import { Avatar } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { Check, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { applicationState } from '../lib/bots.js';
import { formatDay, formatNumber } from '../lib/format.js';
import { useApplication, useUserApplications } from '../lib/queries.js';

import { Loading, LoadError, PersonLink, Tag } from './common.js';

const STATE_TONES = {
  active: 'good',
  suspended: 'bad',
  betaRemoved: 'warning',
  ownerBlocked: 'warning',
  deleted: 'neutral',
} as const;

export function ApplicationStateTag({
  application,
}: {
  readonly application: Pick<AdminApplication, 'deletedAt' | 'suspension'>;
}) {
  const { t } = useTranslation('bots');
  const state = applicationState(application);
  return (
    <span data-application-state={state} className="inline-flex">
      <Tag tone={STATE_TONES[state]}>{t(`application.states.${state}`)}</Tag>
    </span>
  );
}

/** The BOT tag, as the app shows it next to a bot's name; with a check once verified (0.0.28). */
export function BotTag({ verified = false }: { readonly verified?: boolean | undefined }) {
  const { t } = useTranslation('bots');
  return (
    <span
      data-bot-tag
      {...(verified ? { 'data-verified-bot': '' } : {})}
      className="inline-flex"
      title={verified ? t('verification.verifiedTag') : undefined}
    >
      <Tag tone="accent">
        {verified ? <Check aria-hidden="true" strokeWidth={3} className="mr-0.5 size-3" /> : null}
        {t('tag')}
        {verified ? <span className="sr-only">{` · ${t('verification.verifiedTag')}`}</span> : null}
      </Tag>
    </span>
  );
}

/** One application in a list: icon, name, state, servers, created; it opens its page. */
function ApplicationRow({
  a,
  extra,
}: {
  readonly a: AdminApplication;
  readonly extra?: ReactNode;
}) {
  const { t } = useTranslation('bots');
  return (
    <li>
      <Link
        to="/applications/$id"
        params={{ id: a.id }}
        data-application-row={a.id}
        className="flex min-h-14 items-center gap-3 px-4 py-2.5 text-sm hover:bg-surface-hover"
      >
        <Avatar size="md" name={a.name} src={a.iconUrl} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium text-primary">{a.name}</span>
            <ApplicationStateTag application={a} />
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted">
            {t('account.rowDetail', {
              servers: formatNumber(a.guilds.length),
              date: formatDay(a.createdAt),
            })}
          </span>
          {extra}
        </span>
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
      </Link>
    </li>
  );
}

/**
 * On a bot account's page: its application, whose it is and where (docs/07 point 9). Asking
 * for it is viewing it (`application_view`), like opening its page.
 */
export function BotApplication({ botId }: { readonly botId: string }) {
  const { t } = useTranslation('bots');
  const application = useApplication(botId);
  if (application.isPending) return <Loading />;
  if (application.error) return <LoadError error={application.error} />;
  const a = application.data;
  return (
    <div data-bot-application className="flex flex-col gap-2 border-t border-line pt-4">
      <p className="text-xs font-medium text-muted">{t('account.botNotice')}</p>
      <ul className="overflow-hidden rounded-card bg-surface-base ring-1 ring-inset ring-line">
        <ApplicationRow
          a={a}
          extra={
            <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-secondary">
              {t('account.ownedBy')} <PersonLink person={a.owner} noLink />
            </span>
          }
        />
      </ul>
    </div>
  );
}

/** An account's own applications, deleted ones too (its Applications tab). */
export function OwnApplications({ userId }: { readonly userId: string }) {
  const { t } = useTranslation('bots');
  const applications = useUserApplications(userId, true);
  if (applications.isPending) return <Loading />;
  if (applications.error) return <LoadError error={applications.error} />;
  if (applications.data.length === 0) {
    return <p className="py-6 text-center text-sm text-muted">{t('account.empty')}</p>;
  }
  return (
    <ul
      aria-label={t('account.tab')}
      className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
    >
      {applications.data.map((a) => (
        <ApplicationRow key={a.id} a={a} />
      ))}
    </ul>
  );
}

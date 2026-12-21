/** Servers: all of them, with their figures, and each one's page. */
import type { AdminDiscoveryFilter } from '@klang/shared';
import { Avatar, Button, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, Gift, Hash, Volume2 } from 'lucide-react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AuditRows } from '../components/audit-log-list.js';
import { GrantDialog, SubscriptionRow, List, GrantList } from '../components/billing.js';
import {
  SearchBox,
  PageHeader,
  Loading,
  Field,
  Tag,
  LoadError,
  LoadMore,
  PersonLink,
  Section,
  Empty,
} from '../components/common.js';
import { DecisionDialog } from '../components/decision-dialog.js';
import { ServerDiscovery } from '../components/discovery.js';
import { JoinPause } from '../components/join-pause.js';
import { RemoveMenu } from '../components/remove-content.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { api } from '../lib/api.js';
import { useTargetAuditLog } from '../lib/decisions.js';
import { formatDate, formatList, formatNumber, timeAgo } from '../lib/format.js';
import { shownId } from '../lib/ids.js';
import {
  routes,
  useInstanceFeatures,
  useServerBilling,
  useMe,
  useServer,
  useServers,
} from '../lib/queries.js';

/**
 * All of them, or only the Discovery ones (docs/02): to find whom to feature or remove. The
 * `discovery` search parameter is part of the URL: it keeps its name.
 */
const FILTERS = [
  { value: undefined, name: 'all' },
  { value: 'listed', name: 'listed' },
  { value: 'featured', name: 'featured' },
  { value: 'hidden', name: 'hidden' },
] as const satisfies readonly { value: AdminDiscoveryFilter | undefined; name: string }[];

export function Servers() {
  const { t } = useTranslation(['servers', 'common']);
  const { q = '', discovery: discovery } = useSearch({ from: '/panel/servers' });
  const navigate = useNavigate();
  const servers = useServers(q, discovery);
  const rows = servers.data?.pages.flatMap((p) => p.items) ?? [];
  const chosen = FILTERS.find((f) => f.value === discovery) ?? FILTERS[0];
  // The filters are Discovery's: without it (a self-hosted install, docs/14), only the list.
  const { discovery: discoveryOn } = useInstanceFeatures();
  const search = useCallback(
    (value: string) => {
      void navigate({
        to: '/servers',
        search: {
          ...(value === '' ? {} : { q: value }),
          ...(discovery ? { discovery: discovery } : {}),
        },
      });
    },
    [navigate, discovery],
  );

  return (
    <>
      <PageHeader title={t('list.title')} description={t('list.description')} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label={t('list.filtersLabel')} className="flex flex-wrap gap-1">
          {(discoveryOn ? FILTERS : FILTERS.slice(0, 1)).map((f) => (
            <button
              key={f.name}
              role="tab"
              type="button"
              aria-selected={discovery === f.value}
              onClick={() => {
                void navigate({
                  to: '/servers',
                  search: {
                    ...(q === '' ? {} : { q }),
                    ...(f.value ? { discovery: f.value } : {}),
                  },
                });
              }}
              className="h-8 rounded-full px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
            >
              {t(`list.filters.${f.name}.label`)}
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <SearchBox value={q} onChange={search} placeholder={t('list.search')} />
        </div>
      </div>
      {servers.isPending ? (
        <Loading />
      ) : servers.error ? (
        <LoadError error={servers.error} />
      ) : rows.length === 0 ? (
        <Empty>
          {q === '' ? t(`list.filters.${chosen.name}.empty`) : t('list.filters.all.empty')}
        </Empty>
      ) : (
        <ul aria-label={t('list.title')} className="flex flex-col gap-1">
          {rows.map((s) => (
            <li key={s.id}>
              <Link
                to="/servers/$id"
                params={{ id: s.id }}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-card bg-surface-raised px-4 py-2.5 shadow-raised transition-colors duration-150 hover:bg-surface-hover sm:flex-nowrap"
              >
                <Avatar size="md" shape="square" name={s.name} src={s.iconUrl} />
                <div className="min-w-0 flex-1 leading-tight">
                  <p className="truncate text-sm font-semibold">{s.name}</p>
                  <p className="truncate text-xs text-muted">
                    {s.owner ? t('list.ownedBy', { name: s.owner.displayName }) : t('list.noOwner')}
                  </p>
                </div>
                {/* On mobile, the tags drop to their own line, under the name. */}
                <span className="order-last flex basis-full flex-wrap gap-1 pl-11 empty:hidden sm:order-none sm:basis-auto sm:justify-end sm:pl-0">
                  {s.suspended ? <Tag tone="bad">{t('suspended')}</Tag> : null}
                  {s.discovery.featured ? <Tag tone="accent">{t('discovery.featured')}</Tag> : null}
                  {s.discovery.hidden ? (
                    <Tag tone="bad">{t('list.hidden')}</Tag>
                  ) : s.discovery.enabled ? (
                    <Tag>{t('list.listed')}</Tag>
                  ) : null}
                  {s.inVoice > 0 ? (
                    <Tag tone="good">{t('list.inVoice', { count: s.inVoice })}</Tag>
                  ) : null}
                </span>
                <span data-tabular className="shrink-0 text-right text-xs text-secondary sm:w-28">
                  {t('common:members', { count: s.memberCount })}
                </span>
                <span className="hidden w-40 text-right text-xs text-muted md:block">
                  {formatDate(s.createdAt)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={servers.hasNextPage}
        loading={servers.isFetchingNextPage}
        onLoad={() => {
          void servers.fetchNextPage();
        }}
      />
    </>
  );
}

/**
 * A server's billing (admins only): its tier, who pays for it or applies their Pro Tier 1
 * to it, and what the staff has gifted it.
 */
function ServerBilling({ guildId, name }: { readonly guildId: string; readonly name: string }) {
  const { t } = useTranslation(['servers', 'users', 'common']);
  const billing = useServerBilling(guildId, true);
  const [gifting, setGifting] = useState(false);
  if (billing.isPending) return <Loading />;
  if (billing.error) return <LoadError error={billing.error} />;
  const c = billing.data;
  const activeGift = c.grants.some((x) => x.inForce);
  return (
    <Section
      title={t('billing.title')}
      className="lg:col-span-2"
      actions={
        activeGift ? null : (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setGifting(true);
            }}
          >
            <Gift aria-hidden="true" />
            {t('billing.giveTier')}
          </Button>
        )
      }
    >
      <p className="mb-4 text-sm">
        {c.tier === 0 ? (
          t('billing.free')
        ) : (
          <>
            <SafeTrans
              t={t}
              i18nKey={c.tierExpiresAt ? 'billing.tierUntil' : 'billing.tierNoEnd'}
              values={{
                tier: t('common:tier', { n: c.tier }),
                date: c.tierExpiresAt ? formatDate(c.tierExpiresAt) : '',
              }}
              components={{ b: <span className="font-semibold" /> }}
            />
            {c.boostedBy.length > 0
              ? ` ${t('billing.boostedBy', { names: formatList(c.boostedBy.map((p) => p.displayName)) })}`
              : ''}
          </>
        )}
      </p>
      <div className="flex flex-col gap-4">
        <div>
          <h3 className="mb-2 text-sm font-semibold text-secondary">
            {t('users:billing.subscriptions')}
          </h3>
          <List empty={t('billing.noSubscriptions')}>
            {c.subscriptions.map((s) => (
              <SubscriptionRow key={s.id} s={s} withServer={false} />
            ))}
          </List>
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-secondary">{t('users:billing.gifts')}</h3>
          <GrantList grants={c.grants} empty={t('users:billing.noGifts')} />
        </div>
      </div>
      <GrantDialog
        open={gifting}
        onClose={() => {
          setGifting(false);
        }}
        target={{ kind: 'server', id: guildId, name }}
      />
    </Section>
  );
}

/** What the staff has done or looked at about this server (its own tab of the staff log). */
function StaffLog({ guildId }: { readonly guildId: string }) {
  const { t } = useTranslation('decisions');
  const log = useTargetAuditLog('guild', guildId, true);
  const rows = log.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Section title={t('serverPage.staffLog')} className="lg:col-span-2">
      {log.isPending ? null : rows.length === 0 ? (
        <p className="text-sm text-muted">{t('audit.emptyServer')}</p>
      ) : (
        <AuditRows rows={rows} withTarget={false} label={t('serverPage.staffLog')} />
      )}
    </Section>
  );
}

export function Server() {
  const { t } = useTranslation(['servers', 'reports', 'common']);
  const { id } = useParams({ from: '/panel/servers/$id' });
  const page = useServer(id);
  const me = useMe();
  const queryClient = useQueryClient();
  const [suspending, setSuspending] = useState(false);
  const revoke = useMutation({
    mutationFn: (sanctionId: string) =>
      api.post(`${routes.A}/sanctions/${sanctionId}/revoke`, {
        reason: t('page.suspensionLiftedReason'),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries();
    },
  });

  // What a self-hosted install may not have (docs/14). A hook: before any early return.
  const { billing: sellsPlans, discovery: discoveryOn } = useInstanceFeatures();

  if (page.isPending) return <Loading />;
  if (page.error) return <LoadError error={page.error} />;
  const s = page.data;
  const isAdmin = me.data?.role === 'admin';
  const suspension = s.sanctions.find((x) => x.type === 'guild_suspension' && x.revokedAt === null);

  return (
    <>
      <Link
        to="/servers"
        className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('common:nav.servers')}
      </Link>
      {s.bannerUrl ? (
        // Its banner, short and cropped to recognise it; the dialog to remove it shows it
        // whole (16:9). Without a tier it's stored but not shown (docs/06): it's said.
        <div className="relative mb-4 overflow-hidden rounded-card shadow-raised">
          <img
            data-banner
            src={s.bannerUrl}
            alt={t('reports:report.bannerAlt')}
            draggable={false}
            className="h-36 w-full object-cover"
          />
          {s.tier === 0 ? (
            <span className="absolute bottom-2 left-2 rounded-full bg-black/60 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-sm">
              {t('page.bannerHidden')}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="mb-6 flex flex-wrap items-center gap-4">
        <Avatar size="xl" shape="square" name={s.name} src={s.iconUrl} />
        <div className="min-w-0 flex-1">
          <PageHeader
            title={s.name}
            description={
              <span className="inline-flex flex-wrap items-center gap-2">
                {t('page.summary', {
                  members: t('common:members', { count: s.memberCount }),
                  date: formatDate(s.createdAt),
                })}
                {s.tier > 0 ? <Tag tone="accent">{t('common:tier', { n: s.tier })}</Tag> : null}
                {s.suspended ? <Tag tone="bad">{t('suspended')}</Tag> : null}
              </span>
            }
            actions={
              <>
                <RemoveMenu
                  size="sm"
                  owner={{
                    kind: 'server',
                    id: s.id,
                    name: s.name,
                    iconUrl: s.iconUrl,
                    bannerUrl: s.bannerUrl,
                  }}
                />
                {isAdmin ? (
                  suspension ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={revoke.isPending}
                      onClick={() => {
                        revoke.mutate(suspension.id);
                      }}
                    >
                      {t('page.liftSuspension')}
                    </Button>
                  ) : (
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => {
                        setSuspending(true);
                      }}
                    >
                      {t('page.suspend')}
                    </Button>
                  )
                ) : null}
              </>
            }
          />
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title={t('page.server')}>
          <dl className="grid grid-cols-2 gap-3">
            <Field label={t('common:id')}>
              <span className="font-mono text-xs">{shownId(s.id)}</span>
            </Field>
            <Field label={t('page.owner')}>
              <PersonLink person={s.owner} />
            </Field>
            <Field label={t('page.inVoiceNow')}>{formatNumber(s.inVoice)}</Field>
            <Field label={t('page.roles')}>{formatNumber(s.roles.length)}</Field>
          </dl>
        </Section>
        <Section title={t('page.channels', { n: s.channels.length })}>
          <ul className="flex flex-col gap-0.5 text-sm">
            {s.channels.map((c) => (
              <li key={c.id} className="flex items-center gap-2 px-1 py-0.5 text-secondary">
                {c.type === 'voice' ? (
                  <Volume2 aria-hidden="true" className="size-4 text-muted" />
                ) : c.type === 'category' ? (
                  <span className="w-4" />
                ) : (
                  <Hash aria-hidden="true" className="size-4 text-muted" />
                )}
                <span
                  className={cn(
                    'min-w-0 truncate',
                    c.type === 'category' && 'text-xs font-medium text-muted',
                  )}
                >
                  {c.name}
                </span>
                {c.type === 'text' ? (
                  <Link
                    to="/conversations/$channelId"
                    params={{ channelId: c.id }}
                    className="ml-auto inline-flex min-h-10 shrink-0 items-center text-xs text-accent-text hover:underline md:min-h-0"
                  >
                    {t('common:investigate')}
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        </Section>

        <Section title={t('page.sanctionsAndReports')}>
          {s.sanctions.length === 0 && s.reports.length === 0 ? (
            <p className="text-sm text-muted">{t('common:nothing')}</p>
          ) : null}
          <ul className="flex flex-col gap-1 text-sm">
            {s.sanctions.map((x) => (
              <li key={x.id} className="rounded-ui bg-surface-ground px-3 py-2">
                <span className="font-semibold">{t(`reports:sanctions.${x.type}`)}</span> ·{' '}
                {formatDate(x.createdAt)}
                {x.revokedAt ? ` · ${t('page.lifted')}` : ''}
                <p className="text-secondary">{x.reason}</p>
              </li>
            ))}
            {s.reports.map((r) => (
              <li key={r.id}>
                <Link
                  to="/reports/$id"
                  params={{ id: r.id }}
                  className="flex items-center gap-2 rounded-ui px-2 py-1.5 hover:bg-surface-hover"
                >
                  <span className="flex-1">{t(`reports:reasons.${r.reason}`)}</span>
                  <span className="text-xs text-muted">{timeAgo(r.createdAt)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>

        <JoinPause server={s} />

        <Section title={t('page.auditLog')}>
          {s.auditLog.length === 0 ? (
            <p className="text-sm text-muted">{t('common:empty')}</p>
          ) : (
            <ul className="flex flex-col gap-1 text-xs">
              {s.auditLog.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="shrink-0 text-muted max-sm:basis-full sm:w-36">
                    {formatDate(a.createdAt)}
                  </span>
                  <span className="font-mono text-secondary [overflow-wrap:anywhere]">
                    {a.action}
                  </span>
                  <span className="truncate text-muted">{a.actor?.displayName ?? '—'}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>

        {discoveryOn ? <ServerDiscovery server={s} isAdmin={isAdmin} /> : null}

        {isAdmin && sellsPlans ? <ServerBilling guildId={s.id} name={s.name} /> : null}

        <StaffLog guildId={s.id} />
      </div>

      <DecisionDialog
        open={suspending}
        onClose={() => {
          setSuspending(false);
        }}
        subject={{ kind: 'server', id: s.id, name: s.name }}
      />
    </>
  );
}

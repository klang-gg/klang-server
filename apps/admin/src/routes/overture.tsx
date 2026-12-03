/**
 * The Overture Pass in the panel (docs/06, admins only): which phase it's in, the real
 * counter and the passes, with revoking. Refunding goes through the order, on the person's
 * page: a full refund revokes the pass by itself (`order.refunded` arrives).
 */
import {
  formatOvertureNumber,
  type AdminOverture,
  type AdminPass,
  type OverturePhase,
} from '@klang/shared';
import { Button } from '@klang/ui';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ReasonDialog } from '../components/billing.js';
import {
  PageHeader,
  Loading,
  Stat,
  Tag,
  LoadError,
  LoadMore,
  Section,
  Empty,
} from '../components/common.js';
import { api } from '../lib/api.js';
import { formatAmount, formatDate, formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

const QUERY_KEY = ['overture'] as const;

function useOverture() {
  return useInfiniteQuery({
    queryKey: QUERY_KEY,
    initialPageParam: '0',
    queryFn: ({ pageParam }) =>
      api.get<AdminOverture>(`${routes.A}/overture?after=${encodeURIComponent(pageParam)}`),
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

/**
 * The phases, `billing:overture.phases.<key>`.
 */
const PHASES = {
  'no-dates': 'noDates',
  before: 'before',
  presale: 'presale',
  public: 'publicSale',
  closed: 'closed',
} as const satisfies Record<OverturePhase, string>;

function PassRow({ pass, onRevoke }: { readonly pass: AdminPass; readonly onRevoke: () => void }) {
  const { t } = useTranslation('billing');
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card bg-surface-raised px-4 py-3 shadow-raised">
      <span data-tabular className="w-14 font-mono text-base font-semibold">
        {formatOvertureNumber(pass.number)}
      </span>
      {pass.user ? (
        <Link
          to="/users/$id"
          params={{ id: pass.user.id }}
          className="min-w-0 truncate text-sm font-medium text-primary hover:underline"
        >
          @{pass.user.username}
        </Link>
      ) : (
        <span className="text-sm text-muted">{t('overture.deletedAccount')}</span>
      )}
      {pass.status === 'active' ? (
        <Tag tone="good">{t('overture.alive')}</Tag>
      ) : (
        <Tag tone="bad">
          {pass.reason
            ? t('overture.revokedWhy', { why: t(`overture.revokeReasons.${pass.reason}`) })
            : t('overture.revoked')}
        </Tag>
      )}
      <span className="min-w-0 flex-1 text-sm text-secondary">
        {formatDate(pass.purchasedAt)}
        {pass.revokedAt ? t('overture.revokedOn', { date: formatDate(pass.revokedAt) }) : ''}
      </span>
      <span data-tabular className="text-sm text-secondary">
        {formatAmount(pass.amount, pass.currency)}
      </span>
      <span className="hidden font-mono text-xs text-muted lg:block">{pass.providerPaymentId}</span>
      {pass.status === 'active' ? (
        <Button size="sm" variant="ghost" onClick={onRevoke}>
          {t('overture.revoke')}
        </Button>
      ) : null}
    </li>
  );
}

export function OverturePass() {
  const { t } = useTranslation('billing');
  const queryClient = useQueryClient();
  const query = useOverture();
  const [revoking, setRevoking] = useState<AdminPass | null>(null);
  const pages = query.data?.pages ?? [];
  const first = pages[0];
  const passes = pages.flatMap((p) => p.items);

  return (
    <>
      <PageHeader
        title="Overture Pass"
        description={t('overture.description')}
        actions={
          first ? (
            <Tag tone={first.status.phase === 'closed' ? 'neutral' : 'accent'}>
              {t(`overture.phases.${PHASES[first.status.phase]}`)}
            </Tag>
          ) : null
        }
      />

      {first ? (
        <>
          <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat
              label={t('overture.numbersGiven')}
              value={t('overture.ofTotal', {
                n: formatNumber(first.status.sold),
                total: formatNumber(first.status.total),
              })}
              detail={t('overture.left', { count: first.status.left })}
            />
            <Stat label={t('overture.alivePasses')} value={formatNumber(first.active)} />
            <Stat
              label={t('overture.revokedPasses')}
              value={formatNumber(first.revoked)}
              detail={t('overture.numbersDontReturn')}
            />
            <Stat
              label={t('overture.paymentsInProgress')}
              value={formatNumber(first.reservations)}
              detail={t('overture.seatHeld')}
            />
          </div>
          <Section title={t('overture.phasesTitle')} className="mb-6">
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
              {(
                [
                  [t('overture.phases.presale'), first.status.dates.presale],
                  [t('overture.phases.publicSale'), first.status.dates.publicSale],
                  [t('overture.closing'), first.status.dates.closesAt],
                ] as const
              ).map(([name, when]) => (
                <div key={name} className="flex flex-col gap-0.5">
                  <dt className="text-xs font-medium text-muted">{name}</dt>
                  <dd className="text-primary">{when ? formatDate(when) : t('overture.notSet')}</dd>
                </div>
              ))}
            </dl>
            {first.status.closedBy ? (
              <p className="mt-3 text-sm text-secondary">
                {first.status.closedBy === 'sold-out'
                  ? t('overture.closedSoldOut')
                  : t('overture.closedDate')}
              </p>
            ) : null}
          </Section>
        </>
      ) : null}

      {query.isPending ? (
        <Loading />
      ) : query.error ? (
        <LoadError error={query.error} />
      ) : passes.length === 0 ? (
        <Empty>{t('overture.noneSold')}</Empty>
      ) : (
        <>
          <ul aria-label={t('overture.passes')} className="flex flex-col gap-1.5">
            {passes.map((pass) => (
              <PassRow
                key={pass.number}
                pass={pass}
                onRevoke={() => {
                  setRevoking(pass);
                }}
              />
            ))}
          </ul>
          <LoadMore
            hasMore={query.hasNextPage}
            loading={query.isFetchingNextPage}
            onLoad={() => {
              void query.fetchNextPage();
            }}
          />
        </>
      )}

      <ReasonDialog
        open={revoking !== null}
        onClose={() => {
          setRevoking(null);
        }}
        title={
          revoking
            ? t('overture.revokeTitle', { number: formatOvertureNumber(revoking.number) })
            : t('overture.revoke')
        }
        description={t('overture.revokeText')}
        action={t('overture.revokeAction')}
        dangerous
        placeholder={t('overture.revokePlaceholder')}
        onConfirm={async (reason) => {
          if (!revoking) return;
          await api.post(`${routes.A}/overture/${String(revoking.number)}/revoke`, {
            reason,
          });
          await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
        }}
      />
    </>
  );
}

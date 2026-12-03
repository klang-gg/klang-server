/**
 * The business (docs/06): what comes in and what it costs, over the last 30 days.
 *
 * The figure that matters is the one at the bottom right of the first row: if the cost per
 * active user goes over the ARPU, the business doesn't add up however much it grows.
 */
import { UNIT_COSTS, CURRENCY, type AdminMetrics } from '@klang/shared';
import { cn } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';

import { PageHeader, Loading, LoadError, Section } from '../components/common.js';
import { formatAmount, formatNumber, formatPercent } from '../lib/format.js';
import { useMetrics } from '../lib/queries.js';

/** Cents of `CURRENCY`, "$4.99": what's charged and also the estimated costs. */
function dollars(cents: number): string {
  return formatAmount(cents);
}

/**
 * What discount codes take off the MRR (0.0.31), each currency apart: "−$1.00, −€0.50". Null
 * if they take nothing off (or the API is older and doesn't say).
 */
function discountsOf(m: AdminMetrics): string | null {
  const parts = [
    ...((m.mrrDiscount ?? 0) > 0 ? [formatAmount(m.mrrDiscount ?? 0)] : []),
    ...m.mrrInOtherCurrencies.flatMap((o) =>
      (o.discount ?? 0) > 0 ? [formatAmount(o.discount ?? 0, o.currency)] : [],
    ),
  ];
  return parts.length === 0 ? null : parts.map((part) => `−${part}`).join(', ');
}

function Metric({
  label,
  value,
  detail,
  note,
  alert = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
  /** A second line under the detail. */
  readonly note?: string | null;
  readonly alert?: boolean;
}) {
  return (
    <div
      className={cn(
        'rounded-card bg-surface-raised p-4 shadow-raised',
        alert && 'ring-1 ring-inset ring-danger/40',
      )}
    >
      <p className="text-xs font-medium text-muted">{label}</p>
      <p
        data-tabular
        className={cn(
          'mt-1 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-3xl',
          alert && 'text-danger-text',
        )}
      >
        {value}
      </p>
      {detail ? <p className="mt-1 text-xs text-secondary">{detail}</p> : null}
      {note ? (
        <p data-metric-note className="mt-0.5 text-xs text-muted">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function Content({ m }: { readonly m: AdminMetrics }) {
  const { t } = useTranslation(['billing', 'common']);
  const losesMoney = m.cost.perActiveUser > m.arpu && m.activeUsers30d > 0;
  const s = m.subscriptions;
  const discounts = discountsOf(m);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <Metric
          label="MRR"
          value={dollars(m.mrr)}
          detail={
            m.mrrInOtherCurrencies.length === 0
              ? t('business.mrrDetail', { currency: CURRENCY.toUpperCase() })
              : t('business.mrrOtherCurrencies', {
                  currency: CURRENCY.toUpperCase(),
                  others: m.mrrInOtherCurrencies
                    .map((o) => formatAmount(o.mrr, o.currency))
                    .join(', '),
                })
          }
          note={
            m.discountsUnavailable === true
              ? t('business.mrrDiscountsUnavailable')
              : discounts === null
                ? null
                : t('business.mrrDiscounts', { amounts: discounts })
          }
        />
        <Metric
          label="ARPU"
          value={dollars(m.arpu)}
          detail={t('business.arpuDetail', { count: m.activeUsers30d })}
        />
        <Metric
          label={t('business.costPerUser')}
          value={dollars(m.cost.perActiveUser)}
          detail={losesMoney ? t('business.losesMoney') : t('business.belowArpu')}
          alert={losesMoney}
        />
        <Metric
          label={t('business.paying')}
          value={formatPercent(m.paidConversion)}
          detail={t('business.payingDetail', { share: formatPercent(m.signupConversion) })}
        />
      </div>

      <div className="grid grid-cols-2 gap-4 max-lg:grid-cols-1">
        <Section title={t('business.subscriptions')}>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {(
              [
                ['Plus', s.plus],
                ['Pro', s.pro],
                [t('business.serversWithTier', { n: 1 }), s.tier1],
                [t('business.serversWithTier', { n: 2 }), s.tier2],
                [t('business.inGrace'), s.inGrace],
                [t('business.churned'), s.churned30d],
              ] as const
            ).map(([name, value]) => (
              <div key={name} className="flex justify-between gap-3">
                <dt className="text-secondary">{name}</dt>
                <dd data-tabular className="font-medium">
                  {formatNumber(value)}
                </dd>
              </div>
            ))}
          </dl>
        </Section>

        <Section title={t('business.estimatedCost')}>
          <dl className="grid grid-cols-1 gap-y-2 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-secondary">
                {t('business.voiceCost', { count: m.cost.voiceMinutes })}
              </dt>
              <dd data-tabular className="font-medium">
                {dollars(m.cost.voice)}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-secondary">
                {t('business.storageCost', {
                  size: formatNumber(m.cost.attachmentBytes / 1024 ** 3, {
                    maximumFractionDigits: 2,
                  }),
                })}
              </dt>
              <dd data-tabular className="font-medium">
                {dollars(m.cost.storage)}
              </dd>
            </div>
            <div className="flex justify-between gap-3 border-t border-line pt-2">
              <dt className="font-medium">{t('business.total')}</dt>
              <dd data-tabular className="font-semibold">
                {dollars(m.cost.total)}
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-xs text-muted">
            {t('business.costNote', {
              livekit: formatNumber(UNIT_COSTS.livekitPerMinute),
              r2: formatNumber(UNIT_COSTS.r2PerGbMonth),
            })}
          </p>
        </Section>
      </div>

      <Section title={t('business.topVoice')}>
        {m.minutesPerServer.length === 0 ? (
          <p className="text-sm text-muted">{t('business.nobodyTalked')}</p>
        ) : (
          // On mobile, the plan goes under the name and not in its column: that way the figures fit.
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted">
                <th className="pb-2 font-medium">{t('business.server')}</th>
                <th className="hidden pb-2 font-medium sm:table-cell">{t('business.plan')}</th>
                <th className="pb-2 text-right font-medium">{t('business.minutes')}</th>
                <th className="pb-2 text-right font-medium">{t('business.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {m.minutesPerServer.map((g) => (
                <tr key={g.guildId} className="border-t border-line">
                  <td className="py-2 pr-3 [overflow-wrap:anywhere]">
                    <Link to="/servers/$id" params={{ id: g.guildId }} className="hover:underline">
                      {g.name ?? t('business.privateConversation')}
                    </Link>
                    <span className="block text-xs text-muted sm:hidden">
                      {g.tier === 0 ? t('common:plans.free') : t('common:tier', { n: g.tier })}
                    </span>
                  </td>
                  <td className="hidden py-2 text-secondary sm:table-cell">
                    {g.tier === 0 ? t('common:plans.free') : t('common:tier', { n: g.tier })}
                  </td>
                  <td data-tabular className="py-2 text-right">
                    {formatNumber(g.minutes)}
                  </td>
                  <td data-tabular className="py-2 text-right text-secondary">
                    {dollars(Math.round(g.minutes * UNIT_COSTS.livekitPerMinute))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </div>
  );
}

export function Business() {
  const { t } = useTranslation('billing');
  const metrics = useMetrics();
  return (
    <div>
      <PageHeader title={t('business.title')} description={t('business.description')} />
      {metrics.isPending ? (
        <Loading />
      ) : metrics.isError ? (
        <LoadError error={metrics.error} />
      ) : (
        <Content m={metrics.data} />
      )}
    </div>
  );
}

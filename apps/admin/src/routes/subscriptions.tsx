/**
 * Subscriptions (admins only): what's charged with Stripe —individual and server ones— and
 * the plans the staff gifts. Each subscription has its page, with its payments, its history
 * (the webhooks that touched it) and what can be done on Stripe. What was charged through
 * Polar before 0.0.29 is shown as history, without actions.
 */
import {
  CURRENCY,
  PRODUCTS,
  type AdminSubscription,
  type AdminWebhook,
  type Product,
  type SubscriptionStatus,
  type SubscriptionKind,
} from '@klang/shared';
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ReasonDialog,
  SubscriptionStatusTag,
  SubscriptionRow,
  PaymentList,
  PolarHistoryTag,
  GrantList,
  PRODUCT_NAMES,
  amountPer,
  validityOf,
} from '../components/billing.js';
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
import { api } from '../lib/api.js';
import { formatAmount, formatDate, timeAgo } from '../lib/format.js';
import { canActOn } from '../lib/payments.js';
import {
  routes,
  useSubscriptionPayments,
  useGrants,
  useSubscription,
  useSubscriptions,
} from '../lib/queries.js';

/** The screen's search parameters. They're part of the URL: their names stay. */
export interface SubscriptionsSearch {
  readonly q?: string | undefined;
  readonly type?: SubscriptionKind | undefined;
  readonly product?: Product | undefined;
  readonly status?: SubscriptionStatus | undefined;
  readonly view?: 'gifts' | undefined;
  readonly all?: true | undefined;
}

const STATUSES: readonly SubscriptionStatus[] = ['active', 'past_due', 'canceled', 'expired'];

/** Whose: `billing:subscriptions.kinds.<name>`. The values are the URL's `type`: wire. */
const KINDS = [
  { value: undefined, name: 'all' },
  { value: 'individual', name: 'individual' },
  { value: 'server', name: 'server' },
] as const satisfies readonly { value: SubscriptionKind | undefined; name: string }[];

function Pill({
  active,
  onClick,
  children,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className="h-8 rounded-full px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
    >
      {children}
    </button>
  );
}

const SELECT =
  'h-8 rounded-ui bg-surface-ground px-2 text-sm text-primary outline-none ring-1 ring-inset ring-line focus:ring-accent-hover/60';

function SubscriptionList({ search }: { readonly search: SubscriptionsSearch }) {
  const { t } = useTranslation('billing');
  const navigate = useNavigate();
  const { q = '', type: selectedKind, product, status } = search;
  const subscriptions = useSubscriptions({ q, kind: selectedKind, product, status });
  const rows = subscriptions.data?.pages.flatMap((p) => p.items) ?? [];
  const go = useCallback(
    (change: Partial<SubscriptionsSearch>) => {
      const s = { ...search, ...change };
      void navigate({
        to: '/subscriptions',
        search: {
          ...(s.q ? { q: s.q } : {}),
          ...(s.type ? { type: s.type } : {}),
          ...(s.product ? { product: s.product } : {}),
          ...(s.status ? { status: s.status } : {}),
        },
      });
    },
    [navigate, search],
  );
  const onSearch = useCallback(
    (value: string) => {
      go({ q: value });
    },
    [go],
  );
  const filtering =
    q !== '' || selectedKind !== undefined || product !== undefined || status !== undefined;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div
          role="tablist"
          aria-label={t('subscriptions.kindsLabel')}
          className="flex flex-wrap gap-1"
        >
          {KINDS.map((kind) => (
            <Pill
              key={kind.name}
              active={selectedKind === kind.value}
              onClick={() => {
                // Plus and Pro are individual; the tiers, server ones.
                go({ type: kind.value, product: undefined });
              }}
            >
              {t(`subscriptions.kinds.${kind.name}`)}
            </Pill>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm text-secondary">
          {t('subscriptions.plan')}
          <select
            className={SELECT}
            value={product ?? ''}
            onChange={(e) => {
              const value = PRODUCTS.find((p) => p === e.target.value);
              go({ product: value, type: undefined });
            }}
          >
            <option value="">{t('subscriptions.any')}</option>
            {PRODUCTS.map((p) => (
              <option key={p} value={p}>
                {PRODUCT_NAMES[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-secondary">
          {t('subscriptions.status')}
          <select
            className={SELECT}
            value={status ?? ''}
            onChange={(e) => {
              go({ status: STATUSES.find((s) => s === e.target.value) });
            }}
          >
            <option value="">{t('subscriptions.any')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`subscriptionStatus.${s}`)}
              </option>
            ))}
          </select>
        </label>
        <div className="ml-auto w-full max-w-sm">
          <SearchBox value={q} onChange={onSearch} placeholder={t('subscriptions.search')} />
        </div>
      </div>

      {subscriptions.isPending ? (
        <Loading />
      ) : subscriptions.error ? (
        <LoadError error={subscriptions.error} />
      ) : rows.length === 0 ? (
        <Empty>{filtering ? t('subscriptions.noMatch') : t('subscriptions.empty')}</Empty>
      ) : (
        <ul
          aria-label={t('subscriptions.title')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((s) => (
            <SubscriptionRow key={s.id} s={s} />
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={subscriptions.hasNextPage}
        loading={subscriptions.isFetchingNextPage}
        onLoad={() => {
          void subscriptions.fetchNextPage();
        }}
      />
    </>
  );
}

function Grants({ all }: { readonly all: boolean }) {
  const { t } = useTranslation('billing');
  const navigate = useNavigate();
  const grants = useGrants(!all);
  const rows = grants.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <div
        role="tablist"
        aria-label={t('subscriptions.giftsFilterLabel')}
        className="mb-4 flex flex-wrap gap-1"
      >
        <Pill
          active={!all}
          onClick={() => {
            void navigate({ to: '/subscriptions', search: { view: 'gifts' } });
          }}
        >
          {t('grant.inForce')}
        </Pill>
        <Pill
          active={all}
          onClick={() => {
            void navigate({ to: '/subscriptions', search: { view: 'gifts', all: true } });
          }}
        >
          {t('subscriptions.allGifts')}
        </Pill>
      </div>
      <p className="mb-3 text-sm text-muted">{t('subscriptions.giftsNote')}</p>
      {grants.isPending ? (
        <Loading />
      ) : grants.error ? (
        <LoadError error={grants.error} />
      ) : (
        <GrantList
          grants={rows}
          withTarget
          empty={all ? t('subscriptions.noGiftsEver') : t('subscriptions.noGiftsInForce')}
        />
      )}
      <LoadMore
        hasMore={grants.hasNextPage}
        loading={grants.isFetchingNextPage}
        onLoad={() => {
          void grants.fetchNextPage();
        }}
      />
    </>
  );
}

export function Subscriptions() {
  const { t } = useTranslation('billing');
  const search = useSearch({ from: '/panel/subscriptions' });
  const navigate = useNavigate();
  const showGrants = search.view === 'gifts';
  return (
    <>
      <PageHeader title={t('subscriptions.title')} description={t('subscriptions.description')} />
      {/* What's chosen goes in the URL, so the gifts list can be linked to. */}
      <Tabs
        value={showGrants ? 'gifts' : 'subscriptions'}
        onValueChange={(value) => {
          void navigate({
            to: '/subscriptions',
            search: value === 'gifts' ? { view: 'gifts' } : {},
          });
        }}
      >
        <TabsList aria-label={t('subscriptions.tabsLabel')} className="mb-4">
          <TabsTrigger value="subscriptions">{t('subscriptions.title')}</TabsTrigger>
          <TabsTrigger value="gifts">{t('subscriptions.gifts')}</TabsTrigger>
        </TabsList>
        <TabsContent value="subscriptions">
          {showGrants ? null : <SubscriptionList search={search} />}
        </TabsContent>
        <TabsContent value="gifts">
          {showGrants ? <Grants all={search.all === true} /> : null}
        </TabsContent>
      </Tabs>
    </>
  );
}

// --- The detail page ---

function WhatItSays({ w }: { readonly w: AdminWebhook }) {
  const { t } = useTranslation('billing');
  const parts: string[] = [];
  if (w.status) parts.push(t('webhook.status', { status: w.status }));
  if (w.cancelAtPeriodEnd) parts.push(t('webhook.cancelsAtEnd'));
  if (w.currentPeriodEnd) {
    parts.push(t('webhook.periodUntil', { date: formatDate(w.currentPeriodEnd) }));
  }
  if (w.amount !== null) {
    parts.push(t('webhook.total', { amount: formatAmount(w.amount, w.currency ?? CURRENCY) }));
  }
  if (w.refunded) {
    parts.push(t('webhook.refunded', { amount: formatAmount(w.refunded, w.currency ?? CURRENCY) }));
  }
  return <span className="text-secondary">{parts.join(', ')}</span>;
}

function History({ history }: { readonly history: readonly AdminWebhook[] }) {
  const { t } = useTranslation('billing');
  if (history.length === 0) {
    return <p className="text-sm text-muted">{t('webhook.none')}</p>;
  }
  return (
    <ul className="flex flex-col gap-2 text-sm">
      {history.map((w) => (
        <li key={w.eventId} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span className="w-36 shrink-0 text-xs text-muted">{formatDate(w.receivedAt)}</span>
          {w.provider === 'polar' ? <Tag>{t('webhook.polar')}</Tag> : null}
          <span className="font-mono text-xs">{w.type}</span>
          <WhatItSays w={w} />
          {w.error ? (
            <Tag tone="bad">{t('webhook.failed', { error: w.error })}</Tag>
          ) : w.processedAt ? null : (
            <Tag tone="warning">{t('webhook.unprocessed')}</Tag>
          )}
        </li>
      ))}
    </ul>
  );
}

type Action = 'cancel' | 'revoke';

export function SubscriptionPage() {
  const { t } = useTranslation(['billing', 'common']);
  const { id } = useParams({ from: '/panel/subscriptions/$id' });
  const page = useSubscription(id);
  // Polar's payments aren't read any more (history): only a Stripe one's are asked for.
  const payments = useSubscriptionPayments(id, page.data?.provider === 'stripe');
  const queryClient = useQueryClient();
  const [action, setAction] = useState<Action | null>(null);
  const [done, setDone] = useState<string | null>(null);

  if (page.isPending) return <Loading />;
  if (page.error) return <LoadError error={page.error} />;
  const s: AdminSubscription = page.data;
  const alive = canActOn(s);
  const canCancel = alive && s.status !== 'canceled' && !s.cancelAtPeriodEnd;
  const provider = s.provider === 'stripe' ? 'Stripe' : 'Polar';

  const act = async (what: Action, reason: string) => {
    await api.post(`${routes.A}/subscriptions/${id}/${what}`, { reason });
    setDone(what === 'cancel' ? t('subscription.cancelDone') : t('subscription.revokeDone'));
    // The API applied it already (it read it again from Stripe): the page shows it now.
    void queryClient.invalidateQueries({ queryKey: ['subscription', id] });
    void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    void queryClient.invalidateQueries({ queryKey: ['billing'] });
  };

  return (
    <>
      <Link
        to="/subscriptions"
        className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('subscriptions.title')}
      </Link>
      <PageHeader
        title={
          s.server
            ? t('subscription.titleWithServer', {
                product: PRODUCT_NAMES[s.product],
                server: s.server.name,
              })
            : PRODUCT_NAMES[s.product]
        }
        description={
          <span className="inline-flex flex-wrap items-center gap-2">
            <SubscriptionStatusTag s={s} />
            {s.provider === 'polar' ? <PolarHistoryTag /> : null}
            {validityOf(s)}
          </span>
        }
        actions={
          alive ? (
            <>
              {canCancel ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setAction('cancel');
                  }}
                >
                  {t('subscription.cancelAtEnd')}
                </Button>
              ) : null}
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  setAction('revoke');
                }}
              >
                {t('subscription.revokeNow')}
              </Button>
            </>
          ) : null
        }
      />

      {done ? (
        <p
          role="status"
          className="mb-4 rounded-ui bg-surface-raised px-4 py-3 text-sm shadow-raised"
        >
          {done}
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title={t('subscription.section')}>
          <dl className="grid grid-cols-2 gap-3">
            <Field label={t('subscription.payer')}>
              <PersonLink person={s.user} />
            </Field>
            {s.server ? (
              <Field label={t('subscription.server')}>
                <Link to="/servers/$id" params={{ id: s.server.id }} className="hover:underline">
                  {s.server.name}
                </Link>
              </Field>
            ) : (
              <Field label={t('subscription.tier1In')}>
                {s.boostedServer ? (
                  <Link
                    to="/servers/$id"
                    params={{ id: s.boostedServer.id }}
                    className="hover:underline"
                  >
                    {s.boostedServer.name}
                  </Link>
                ) : (
                  '—'
                )}
              </Field>
            )}
            <Field label={t('subscription.amount')}>
              {amountPer(s.amount, s.currency, s.interval)}
            </Field>
            <Field label={t('subscription.since')}>{formatDate(s.createdAt)}</Field>
            <Field label={t('subscription.periodEnd')}>{formatDate(s.currentPeriodEnd)}</Field>
            <Field label={t('subscription.pastDueSince')}>{formatDate(s.pastDueSince)}</Field>
            <Field label={t('subscription.refunded')}>{formatDate(s.refundedAt)}</Field>
            <Field label={t('subscription.lastChange')}>{timeAgo(s.updatedAt)}</Field>
            <Field label={t('subscription.providerId', { provider })}>
              <span className="font-mono text-xs">{s.providerSubscriptionId}</span>
            </Field>
            <Field label={t('subscription.providerCustomer', { provider })}>
              <span className="font-mono text-xs">{s.providerCustomerId ?? '—'}</span>
            </Field>
          </dl>
        </Section>

        <Section title={t('subscription.history')}>
          <History history={s.history} />
        </Section>
      </div>

      <h2 className="mb-2 mt-6 text-sm font-semibold text-secondary">
        {t('subscription.payments')}
      </h2>
      {s.provider === 'polar' ? (
        <p className="py-6 text-center text-sm text-muted">{t('subscription.polarPayments')}</p>
      ) : (
        <PaymentList query={payments} empty={t('subscription.noPayments')} />
      )}

      <ReasonDialog
        open={action === 'cancel'}
        onClose={() => {
          setAction(null);
        }}
        title={t('subscription.cancelAtEnd')}
        description={t('subscription.cancelText', { date: formatDate(s.currentPeriodEnd) })}
        action={t('subscription.cancelAtEnd')}
        placeholder={t('subscription.cancelPlaceholder')}
        onConfirm={(reason) => act('cancel', reason)}
      />
      <ReasonDialog
        open={action === 'revoke'}
        onClose={() => {
          setAction(null);
        }}
        title={t('subscription.revokeNow')}
        description={t('subscription.revokeText')}
        action={t('subscription.revokeNow')}
        dangerous
        placeholder={t('subscription.revokePlaceholder')}
        onConfirm={(reason) => act('revoke', reason)}
      />
    </>
  );
}

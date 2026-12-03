/**
 * The billing pieces the panel's screens share (admins only): subscriptions, Stripe's payments
 * with their invoices and refunds, and the plans the staff gifts.
 *
 * Cancelling or revoking on Stripe is applied by the API at once (it reads the subscription
 * again). A refund ends what it paid for only if it's whole, when Stripe's webhook arrives, a
 * moment later. What was charged through Polar, before 0.0.29, is history: shown, never acted on.
 *
 * The request bodies (`amount`, `reason`, `comment`, `until`…) are the API's: wire.
 */
import {
  ErrorCode,
  KNOWN_REFUND_REASONS,
  REFUND_REASONS,
  type AdminGrant,
  type AdminPaymentsPage,
  type AdminPayment,
  type AdminSubscriptionRow,
  type CreateGrant,
  type RefundReason,
  type Product,
  type SubscriptionStatus,
} from '@klang/shared';
import { Button, Dialog, DialogContent, cn } from '@klang/ui';
import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  type UseInfiniteQueryResult,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Gift } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { translate } from '../i18n/index.js';
import { ApiRequestError, api } from '../lib/api.js';
import { detailText, genericFailure } from '../lib/errors.js';
import { activeLanguageNumber, formatAmount, formatDate } from '../lib/format.js';
import { centsOf, isRefundable, knownPaymentStatus, paymentTone } from '../lib/payments.js';
import { routes } from '../lib/queries.js';

import { Tag, LoadMore, PersonLink } from './common.js';

/** A product's name; they're product names, the same in every language. */
export const PRODUCT_NAMES: Record<Product, string> = {
  plus: 'Plus',
  pro: 'Pro',
  tier1: 'Tier 1',
  tier2: 'Tier 2',
};

/** A subscription status in words, in the active language. */
export function subscriptionStatusName(status: SubscriptionStatus): string {
  return translate(`billing:subscriptionStatus.${status}`);
}

/** A payment's status in words; one without a text, as Stripe says it. */
function paymentStatusName(status: string): string {
  const known = knownPaymentStatus(status);
  return known ? translate(`billing:paymentStatus.${known}`) : status;
}

/** A refund's reason in words (Stripe's, or Polar's in the history); one we don't know, as is. */
function reasonName(reason: string): string {
  const known = KNOWN_REFUND_REASONS.find((m) => m === reason);
  return known ? translate(`billing:refundReasons.${known}`) : reason;
}

/** The text of an API error, with the payment provider's detail if it has one. */
export function billingErrorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.SERVICE_UNAVAILABLE) {
      return translate('billing:notConfigured');
    }
    const details = error.details as Record<string, unknown> | null | undefined;
    const extra = Object.entries(details ?? {})
      .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
      .map(([field, value]) => detailText(field, value, error.status))[0];
    return extra ? `${error.message} ${extra}` : error.message;
  }
  return error instanceof Error ? error.message : genericFailure();
}

/** "Polar (history)": what was charged through Polar before 0.0.29, which can't be acted on. */
export function PolarHistoryTag() {
  const { t } = useTranslation('billing');
  return <Tag>{t('polarHistory')}</Tag>;
}

export function SubscriptionStatusTag({ s }: { readonly s: AdminSubscriptionRow }) {
  const { t } = useTranslation('billing');
  if (s.refundedAt) return <Tag tone="bad">{t('subscription.refunded')}</Tag>;
  if (s.status === 'active' && s.cancelAtPeriodEnd) {
    return <Tag>{t('subscription.cancelsAtEnd')}</Tag>;
  }
  const tone = s.status === 'active' ? 'good' : s.status === 'past_due' ? 'warning' : 'neutral';
  return <Tag tone={tone}>{t(`subscriptionStatus.${s.status}`)}</Tag>;
}

/**
 * Until when it gives benefits, or when it renews, in a short sentence. Called while
 * rendering components that translate, so it's in the language they paint in.
 */
export function validityOf(s: AdminSubscriptionRow): string {
  if (!s.hasBenefits) return translate('billing:validity.noBenefits');
  if (s.status === 'past_due') {
    return translate('billing:validity.grace', { date: formatDate(s.pastDueUntil) });
  }
  if (s.status === 'canceled' || s.cancelAtPeriodEnd) {
    return translate('billing:validity.until', { date: formatDate(s.currentPeriodEnd) });
  }
  if (s.pendingChange) {
    const { product, interval, since } = s.pendingChange;
    return translate(
      interval === 'year'
        ? 'billing:validity.changesToYearly'
        : 'billing:validity.changesToMonthly',
      { product: PRODUCT_NAMES[product], date: formatDate(since) },
    );
  }
  return translate('billing:validity.renews', { date: formatDate(s.currentPeriodEnd) });
}

/** "$4.99 a month", `4,99 US$ al año`. */
export function amountPer(amount: number, currency: string, interval: string): string {
  return translate(interval === 'year' ? 'billing:perYear' : 'billing:perMonth', {
    amount: formatAmount(amount, currency),
  });
}

/** A subscription in a list, linked to its page. */
export function SubscriptionRow({
  s,
  withPerson = true,
  withServer = true,
}: {
  readonly s: AdminSubscriptionRow;
  /** Who pays: redundant on that person's page. */
  readonly withPerson?: boolean;
  /** Which server: redundant on that server's page. */
  readonly withServer?: boolean;
}) {
  const { t } = useTranslation('billing');
  const server = withServer ? s.server : null;
  return (
    <li>
      <Link
        to="/subscriptions/$id"
        params={{ id: s.id }}
        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-sm transition-colors duration-150 hover:bg-surface-hover"
      >
        {/* On mobile: the product, its status and the amount on top; below, whose it is and
            until when. Fixed columns, from `sm`. */}
        <span className="shrink-0 font-semibold sm:w-14">{PRODUCT_NAMES[s.product]}</span>
        <SubscriptionStatusTag s={s} />
        {s.provider === 'polar' ? <PolarHistoryTag /> : null}
        <span className="min-w-0 truncate max-sm:order-1 max-sm:basis-full sm:flex-1">
          {server ? <span className="text-primary">{server.name}</span> : null}
          {server && withPerson ? (
            <span className="text-muted"> {t('subscription.paidBy')} </span>
          ) : null}
          {!server && s.server && withPerson ? (
            <span className="text-muted">{t('subscription.paidByStart')} </span>
          ) : null}
          {withPerson ? <PersonLink person={s.user} noLink /> : null}
        </span>
        <span data-tabular className="ml-auto text-right text-secondary sm:ml-0 sm:w-36">
          {amountPer(s.amount, s.currency, s.interval)}
        </span>
        <span className="text-xs text-muted max-sm:order-2 max-sm:basis-full sm:w-44 sm:text-right">
          {validityOf(s)}
        </span>
      </Link>
    </li>
  );
}

export function List({
  empty,
  children,
}: {
  readonly empty: string;
  readonly children: ReactNode[];
}) {
  if (children.length === 0) return <p className="py-6 text-center text-sm text-muted">{empty}</p>;
  return (
    <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
      {children}
    </ul>
  );
}

const FIELD =
  'w-full rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-line focus:ring-accent-hover/60';

function ReasonField({
  value,
  onChange,
  label,
  placeholder,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label?: string;
  readonly placeholder: string;
}) {
  const { t } = useTranslation('billing');
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-secondary">{label ?? t('reasonLabel')}</span>
      <textarea
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        rows={3}
        maxLength={500}
        placeholder={placeholder}
        className={cn(FIELD, 'resize-none py-2')}
      />
    </label>
  );
}

/**
 * An action that asks for a reason: cancel, revoke, remove a gift. The button says what's
 * going to happen (docs/08).
 */
export function ReasonDialog({
  open,
  onClose,
  title,
  description,
  action,
  dangerous = false,
  placeholder,
  onConfirm,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  readonly dangerous?: boolean;
  readonly placeholder: string;
  readonly onConfirm: (reason: string) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const run = useMutation({
    mutationFn: () => onConfirm(reason.trim()),
    onSuccess: () => {
      setReason('');
      onClose();
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={title}
        description={description}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button
              variant={dangerous ? 'danger' : 'primary'}
              disabled={reason.trim().length < 3 || run.isPending}
              onClick={() => {
                run.mutate();
              }}
            >
              {action}
            </Button>
          </>
        }
      >
        <ReasonField value={reason} onChange={setReason} placeholder={placeholder} />
        {run.error ? (
          <p role="alert" className="mt-2 text-sm text-danger-text">
            {billingErrorText(run.error)}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// --- Payments and refunds ---

/** Stripe's page of an invoice: only an https link is opened. */
function invoiceHref(url: string | null): string | null {
  return url?.startsWith('https://') ? url : null;
}

function RefundDialog({
  payment,
  onClose,
}: {
  readonly payment: AdminPayment | null;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['billing', 'common']);
  const queryClient = useQueryClient();
  const max = payment?.refundable ?? 0;
  const [amountText, setAmountText] = useState<string | null>(null);
  const [reason, setReason] = useState<RefundReason>('requested_by_customer');
  const [comment, setComment] = useState('');
  // By default, everything left to refund, written as the active language writes it.
  const text = amountText ?? activeLanguageNumber(max / 100);
  const cents = centsOf(text);
  const valid = payment !== null && isRefundable(cents, payment);

  const refund = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/payments/${payment?.id ?? ''}/refund`, {
        amount: cents,
        reason,
        comment: comment.trim(),
      }),
    onSuccess: () => {
      setAmountText(null);
      setComment('');
      void queryClient.invalidateQueries({ queryKey: ['payments'] });
      // A whole refund ends what it paid for (through Stripe's webhook, in a moment).
      void queryClient.invalidateQueries({ queryKey: ['subscription'] });
      void queryClient.invalidateQueries({ queryKey: ['billing'] });
      onClose();
    },
  });

  return (
    <Dialog
      open={payment !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={t('refund.title')}
        description={
          payment
            ? t('refund.description', {
                payment: payment.description,
                date: formatDate(payment.createdAt),
                max: formatAmount(max, payment.currency),
              })
            : ''
        }
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="danger"
              disabled={!valid || comment.trim().length < 3 || refund.isPending}
              onClick={() => {
                refund.mutate();
              }}
            >
              {valid
                ? t('refund.refundAmount', { amount: formatAmount(cents, payment.currency) })
                : t('refund.refund')}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-secondary">
            {payment?.invoice ? t('refund.withCreditNote') : t('refund.withoutInvoice')}
          </p>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-secondary">
              {t('refund.amountIn', { currency: (payment?.currency ?? '').toUpperCase() })}
            </span>
            <input
              inputMode="decimal"
              value={text}
              onChange={(e) => {
                setAmountText(e.target.value);
              }}
              className={cn(FIELD, 'h-10')}
              aria-invalid={!valid}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-secondary">{t('refund.reasonLabel')}</span>
            <select
              value={reason}
              onChange={(e) => {
                setReason(e.target.value as RefundReason);
              }}
              className={cn(FIELD, 'h-10')}
            >
              {REFUND_REASONS.map((m) => (
                <option key={m} value={m}>
                  {t(`refundReasons.${m}`)}
                </option>
              ))}
            </select>
          </label>
          <ReasonField
            value={comment}
            onChange={setComment}
            label={t('refund.whyLabel')}
            placeholder={t('refund.whyPlaceholder')}
          />
          {refund.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {billingErrorText(refund.error)}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Stripe's payments (of a person or of a subscription), each with its invoice and its refunds,
 * and "Refund" on those with something left.
 */
export function PaymentList({
  query,
  empty,
}: {
  readonly query: UseInfiniteQueryResult<InfiniteData<AdminPaymentsPage>>;
  readonly empty: string;
}) {
  const { t } = useTranslation(['billing', 'common']);
  const [refunding, setRefunding] = useState<AdminPayment | null>(null);
  if (query.isPending) {
    return <p className="py-6 text-center text-sm text-muted">{t('common:loading')}</p>;
  }
  if (query.error) {
    return <p className="py-6 text-center text-sm text-muted">{billingErrorText(query.error)}</p>;
  }
  const payments = query.data.pages.flatMap((p) => p.items);
  return (
    <>
      <List empty={empty}>
        {payments.map((p) => {
          const href = invoiceHref(p.invoice?.url ?? null);
          return (
            <li key={p.id} className="flex flex-col gap-1 px-4 py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="shrink-0 text-xs text-muted max-sm:basis-full sm:w-36">
                  {formatDate(p.createdAt)}
                </span>
                <span className="min-w-0 flex-1 truncate">{p.description}</span>
                <Tag tone={paymentTone(p.status)}>{paymentStatusName(p.status)}</Tag>
                <span data-tabular className="text-right font-medium sm:w-24">
                  {formatAmount(p.total, p.currency)}
                </span>
                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="text-xs text-accent-text underline-offset-4 hover:underline"
                  >
                    {p.invoice?.number
                      ? t('payments.invoiceNumber', { number: p.invoice.number })
                      : t('payments.invoice')}
                  </a>
                ) : null}
                {p.subscriptionId ? (
                  <Link
                    to="/subscriptions/$id"
                    params={{ id: p.subscriptionId }}
                    className="text-xs text-accent-text hover:underline"
                  >
                    {t('payments.subscription')}
                  </Link>
                ) : null}
                {p.refundable > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setRefunding(p);
                    }}
                  >
                    {t('refund.refund')}
                  </Button>
                ) : null}
              </div>
              {p.tax !== null && p.tax > 0 ? (
                <p className="pl-[9.75rem] text-xs text-muted max-sm:pl-0">
                  {t('payments.taxIncluded', { amount: formatAmount(p.tax, p.currency) })}
                </p>
              ) : null}
              {p.discount ? (
                <p data-payment-discount className="pl-[9.75rem] text-xs text-muted max-sm:pl-0">
                  {/* "In the proration" (0.0.31): Stripe put it inside the prorated lines of a
                      change of plan, and the API worked it out from them. */}
                  {p.discount.codes.length > 0
                    ? t(
                        p.discount.prorated
                          ? 'payments.discountLineProrated'
                          : 'payments.discountLine',
                        {
                          codes: p.discount.codes.join(', '),
                          amount: formatAmount(p.discount.amount, p.currency),
                        },
                      )
                    : t(
                        p.discount.prorated
                          ? 'payments.discountNoCodeProrated'
                          : 'payments.discountNoCode',
                        { amount: formatAmount(p.discount.amount, p.currency) },
                      )}
                </p>
              ) : null}
              {p.invoice === null ? (
                <p className="pl-[9.75rem] text-xs text-muted max-sm:pl-0">
                  {t('payments.noInvoice')}
                </p>
              ) : null}
              {p.refunds.map((r) => (
                <p key={r.id} className="pl-[9.75rem] text-xs text-secondary max-sm:pl-0">
                  {r.reason
                    ? t('payments.refundLine', {
                        amount: formatAmount(r.amount, r.currency),
                        date: formatDate(r.createdAt),
                        reason: reasonName(r.reason),
                      })
                    : t('payments.refundLineNoReason', {
                        amount: formatAmount(r.amount, r.currency),
                        date: formatDate(r.createdAt),
                      })}
                  {r.status === 'succeeded' ? '' : ` (${r.status})`}
                </p>
              ))}
            </li>
          );
        })}
      </List>
      <LoadMore
        hasMore={query.hasNextPage}
        loading={query.isFetchingNextPage}
        onLoad={() => {
          void query.fetchNextPage();
        }}
      />
      <RefundDialog
        key={refunding?.id ?? 'none'}
        payment={refunding}
        onClose={() => {
          setRefunding(null);
        }}
      />
    </>
  );
}

// --- Gifted plans ---

/** How long a gift lasts, `billing:grant.durations.<id>`. */
const DURATIONS = [
  { id: 'month', months: 1 },
  { id: 'quarter', months: 3 },
  { id: 'year', months: 12 },
  { id: 'forever', months: null },
  { id: 'date', months: null },
] as const;
type Duration = (typeof DURATIONS)[number]['id'];

function untilOf(duration: Duration, day: string): string | null {
  const option = DURATIONS.find((d) => d.id === duration);
  if (duration === 'date') {
    // Until the end of that day, in the giver's time zone.
    return day === '' ? '' : new Date(`${day}T23:59:59`).toISOString();
  }
  if (!option?.months) return null;
  const end = new Date();
  end.setMonth(end.getMonth() + option.months);
  return end.toISOString();
}

/** Give a plan to a person or a tier to a server, without charge. */
export function GrantDialog({
  open,
  onClose,
  target,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly target:
    | { readonly kind: 'user'; readonly id: string; readonly name: string }
    | { readonly kind: 'server'; readonly id: string; readonly name: string };
}) {
  const { t } = useTranslation(['billing', 'common']);
  const queryClient = useQueryClient();
  const options =
    target.kind === 'user'
      ? ([
          { value: 'plus', name: 'Plus' },
          { value: 'pro', name: 'Pro' },
        ] as const)
      : ([
          { value: 'tier1', name: 'Tier 1' },
          { value: 'tier2', name: 'Tier 2' },
        ] as const);
  const [what, setWhat] = useState<'plus' | 'pro' | 'tier1' | 'tier2'>(options[0].value);
  const [duration, setDuration] = useState<Duration>('month');
  const [day, setDay] = useState('');
  const [reason, setReason] = useState('');
  const until = untilOf(duration, day);
  const chosen = options.find((o) => o.value === what) ?? options[0];

  const give = useMutation({
    mutationFn: () => {
      const common = { until: until === '' ? null : until, reason: reason.trim() };
      const body: CreateGrant =
        target.kind === 'user'
          ? { ...common, userId: target.id, plan: what === 'pro' ? 'pro' : 'plus' }
          : { ...common, guildId: target.id, tier: what === 'tier2' ? 2 : 1 };
      return api.post<AdminGrant>(`${routes.A}/grants`, body);
    },
    onSuccess: () => {
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['billing'] });
      void queryClient.invalidateQueries({ queryKey: ['grants'] });
      onClose();
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={
          target.kind === 'user'
            ? t('grant.planTitle', { name: target.name })
            : t('grant.tierTitle', { name: target.name })
        }
        description={target.kind === 'user' ? t('grant.planText') : t('grant.tierText')}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              disabled={reason.trim().length < 3 || until === '' || give.isPending}
              onClick={() => {
                give.mutate();
              }}
            >
              {t('grant.give', { what: chosen.name })}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <fieldset className="flex flex-wrap gap-2">
            <legend className="pb-2 text-sm font-medium text-secondary">{t('grant.what')}</legend>
            {options.map((o) => (
              <label
                key={o.value}
                className={cn(
                  'flex h-9 cursor-pointer items-center gap-2 rounded-ui px-3 text-sm ring-1 ring-inset ring-line has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                  what === o.value && 'bg-surface-selected ring-line-strong',
                )}
              >
                <input
                  type="radio"
                  name="grant-plan"
                  checked={what === o.value}
                  onChange={() => {
                    setWhat(o.value);
                  }}
                  className="sr-only"
                />
                {o.name}
              </label>
            ))}
          </fieldset>
          <fieldset className="flex flex-wrap items-center gap-2">
            <legend className="pb-2 text-sm font-medium text-secondary">
              {t('grant.untilWhen')}
            </legend>
            {DURATIONS.map((d) => (
              <button
                key={d.id}
                type="button"
                aria-pressed={duration === d.id}
                onClick={() => {
                  setDuration(d.id);
                }}
                className="h-8 rounded-full px-3 text-sm ring-1 ring-inset ring-line aria-pressed:bg-surface-selected aria-pressed:ring-line-strong"
              >
                {t(`grant.durations.${d.id}`)}
              </button>
            ))}
            {duration === 'date' ? (
              <input
                type="date"
                aria-label={t('grant.endDate')}
                value={day}
                min={new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}
                onChange={(e) => {
                  setDay(e.target.value);
                }}
                className={cn(FIELD, 'h-8 w-auto')}
              />
            ) : null}
          </fieldset>
          <p className="text-sm text-muted">
            {until === null
              ? t('grant.noExpiry')
              : until === ''
                ? t('grant.chooseDay')
                : t('grant.expires', { date: formatDate(until) })}
          </p>
          <ReasonField
            value={reason}
            onChange={setReason}
            placeholder={t('grant.reasonPlaceholder')}
          />
          {give.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {billingErrorText(give.error)}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function GrantStatus({ r }: { readonly r: AdminGrant }): ReactNode {
  const { t } = useTranslation('billing');
  if (r.inForce) return <Tag tone="good">{t('grant.inForce')}</Tag>;
  if (r.removedBy) return <Tag>{t('grant.removed')}</Tag>;
  return <Tag>{t('grant.expired')}</Tag>;
}

/** The staff's gifts, with "Remove" on those still in force. */
export function GrantList({
  grants,
  withTarget = false,
  empty,
}: {
  readonly grants: readonly AdminGrant[];
  readonly withTarget?: boolean;
  readonly empty: string;
}) {
  const { t } = useTranslation(['billing', 'common']);
  const queryClient = useQueryClient();
  const [removing, setRemoving] = useState<AdminGrant | null>(null);
  return (
    <>
      <List empty={empty}>
        {grants.map((r) => (
          <li key={r.id} className="flex items-start gap-3 px-4 py-3 text-sm">
            <Gift aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">
                  {r.plan ? PRODUCT_NAMES[r.plan] : t('common:tier', { n: r.tier ?? '' })}
                </span>
                <GrantStatus r={r} />
                <span className="text-secondary">
                  {r.until ? t('grant.until', { date: formatDate(r.until) }) : t('grant.noEnd')}
                </span>
                {withTarget ? (
                  r.server ? (
                    <Link
                      to="/servers/$id"
                      params={{ id: r.server.id }}
                      className="font-medium text-primary hover:underline"
                    >
                      {r.server.name}
                    </Link>
                  ) : (
                    <PersonLink person={r.user} />
                  )
                ) : null}
              </p>
              <p className="mt-0.5 text-secondary">{r.reason}</p>
              <p className="mt-0.5 text-xs text-muted">
                {t('grant.givenBy', {
                  name: r.createdBy?.displayName ?? t('grant.someoneOnStaff'),
                  date: formatDate(r.createdAt),
                })}
                {r.removedBy && r.endedAt
                  ? t('grant.removedBy', {
                      name: r.removedBy.displayName,
                      date: formatDate(r.endedAt),
                    })
                  : ''}
              </p>
            </div>
            {r.inForce ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setRemoving(r);
                }}
              >
                {t('common:remove')}
              </Button>
            ) : null}
          </li>
        ))}
      </List>
      <ReasonDialog
        open={removing !== null}
        onClose={() => {
          setRemoving(null);
        }}
        title={t('grant.removeTitle')}
        description={t('grant.removeText')}
        action={t('grant.removeTitle')}
        dangerous
        placeholder={t('grant.removePlaceholder')}
        onConfirm={async (reason) => {
          await api.post(`${routes.A}/grants/${removing?.id ?? ''}/revoke`, { reason });
          void queryClient.invalidateQueries({ queryKey: ['billing'] });
          void queryClient.invalidateQueries({ queryKey: ['grants'] });
        }}
      />
    </>
  );
}

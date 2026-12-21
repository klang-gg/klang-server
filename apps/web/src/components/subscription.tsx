/**
 * Plans and subscriptions (docs/06): the Settings section, upgrading a server, the
 * past-due notice and the return from checkout.
 *
 * Everything that changes arrives through the gateway: when you pay with Stripe, this screen
 * finds out by itself. That's why nothing is asked of the API here after buying. Checkout
 * happens inside the app (`pay` in lib/subscription.ts, the dialog in checkout-dialog.tsx).
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import {
  PRICES,
  approximateCharge,
  decidePlanChange,
  getEntitlements,
  hasActivePayment,
  unlockedBy,
  renewalAfterChange,
  effectiveTier,
  formatOvertureNumber,
  type VideoQuality,
  type PendingChange,
  type Interval,
  type MySubscription,
  type BillingTerm,
  type Product,
  type PlanGift,
  type Server,
  type SubscriptionStatus,
  type ServerSubscription,
} from '@klang/shared';
import { Badge, Button, Dialog, DialogContent, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Link } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { CreditCard, Gem } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { useCanBuyOverture } from '../lib/overture.js';
import { useCurrentUser } from '../lib/session.js';
import {
  openSettings,
  closeSettings,
  purchaseErrorKey,
  manageErrorKey,
  useOpenBillingPortal,
  useApplyIncludedTier,
  useManageSubscription,
  pay,
  useBilling,
  useChangePreview,
  usePayment,
  useSaleCurrency,
  useSubscription,
} from '../lib/subscription.js';

import { ConfirmDialog } from './confirm-dialog.js';
import { LimitHere } from './decision-notice.js';
import {
  RedeemGiftCode,
  MyOverturePass,
  OverturePurchaseCard,
  useServerOvertureText,
} from './overture.js';

type T = TFunction<'subscription'>;

/** The key of each plan's or tier's name (`subscription` namespace). */
const NAME_KEY = {
  free: 'plans.free',
  plus: 'plans.plus',
  pro: 'plans.pro',
  tier1: 'plans.tier1',
  tier2: 'plans.tier2',
} as const satisfies Record<Product | 'free', string>;

const MB = 1024 * 1024;

/**
 * What comes out of entitlements as is, as the server applies it: the emojis and ticket
 * panels that fit in a server of each tier and the most your files can add up to with each
 * plan.
 */
const TIER_EMOJIS = {
  1: getEntitlements({ tier: 1 }).maxEmojis,
  2: getEntitlements({ tier: 2 }).maxEmojis,
} as const;
const TIER_STICKERS = {
  1: getEntitlements({ tier: 1 }).maxStickers,
  2: getEntitlements({ tier: 2 }).maxStickers,
} as const;
const TIER_TICKET_PANELS = {
  1: getEntitlements({ tier: 1 }).maxTicketPanels,
  2: getEntitlements({ tier: 2 }).maxTicketPanels,
} as const;
const STORAGE = {
  plus: getEntitlements(null, 'plus').maxStorageBytes,
  pro: getEntitlements(null, 'pro').maxStorageBytes,
} as const;

/** What each thing brings, in the words of docs/06: keys, translated when painting. */
const PERKS = {
  plus: [
    { key: 'perks.filesUpTo', bytes: 100 * MB },
    { key: 'perks.storage', bytes: STORAGE.plus },
    'perks.yourScreen1080p60',
    'perks.yourVoice128',
    'perks.animatedAvatarAndBanner',
    'perks.profileTheme',
    { key: 'perks.ownThemes', themes: 10 },
    'perks.badge',
    'perks.support',
  ],
  pro: [
    { key: 'perks.filesUpTo', bytes: 500 * MB },
    { key: 'perks.storage', bytes: STORAGE.pro },
    'perks.yourScreen1440p60',
    'perks.yourVoice256',
    { key: 'perks.ownThemes', themes: 50 },
    'perks.everythingInPlus',
    'perks.aTier1',
    'perks.support',
  ],
  tier1: [
    'perks.screen1080p60ForEveryone',
    'perks.voice128',
    'perks.fiveScreens',
    { key: 'perks.filesUpTo', bytes: 100 * MB },
    'perks.animatedIconAndBanner',
    { key: 'perks.emojis', emojis: TIER_EMOJIS[1] },
    { key: 'perks.stickers', stickers: TIER_STICKERS[1] },
    { key: 'perks.ticketPanels', panels: TIER_TICKET_PANELS[1] },
    'perks.support',
  ],
  tier2: [
    'perks.screen1440p60ForEveryone',
    'perks.voice256',
    'perks.tenScreens',
    { key: 'perks.filesUpTo', bytes: 250 * MB },
    'perks.upTo500Channels',
    'perks.customInvite',
    { key: 'perks.emojis', emojis: TIER_EMOJIS[2] },
    { key: 'perks.stickers', stickers: TIER_STICKERS[2] },
    { key: 'perks.ticketPanels', panels: TIER_TICKET_PANELS[2] },
    'perks.support',
  ],
} as const satisfies Record<Product, readonly unknown[]>;

type Perk = (typeof PERKS)[Product][number];

/** "January 3"; with the year if it isn't this one (a gift from the staff can last more than one). */
function date(f: Formatter, iso: string | null): string {
  if (iso === null) return '';
  const day = new Date(iso);
  return f.date(day, {
    day: 'numeric',
    month: 'long',
    ...(day.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** "You have Pro, a gift from the Klang team, until January 3." */
function giftText(t: T, f: Formatter, gift: PlanGift): string {
  const plan = t(NAME_KEY[gift.plan]);
  return gift.until === null
    ? t('gift.indefinite', { plan })
    : t('gift.until', { plan, date: date(f, gift.until) });
}

/** Monthly or yearly. Yearly is two months free. */
function IntervalPicker({
  value,
  onChange,
}: {
  readonly value: Interval;
  readonly onChange: (interval: Interval) => void;
}) {
  const { t } = useTranslation('subscription');
  const options: readonly { value: Interval; text: string }[] = [
    { value: 'month', text: t('interval.monthly') },
    { value: 'year', text: t('interval.yearly') },
  ];
  return (
    <fieldset className="flex w-fit gap-1 rounded-ui bg-surface-ground p-1">
      <legend className="sr-only">{t('interval.legend')}</legend>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'relative flex h-8 cursor-pointer items-center rounded-[6px] px-3 text-sm font-medium transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
            value === option.value
              ? 'bg-surface-raised text-primary shadow-raised'
              : 'text-secondary hover:text-primary',
          )}
        >
          <input
            type="radio"
            name="interval"
            value={option.value}
            checked={value === option.value}
            onChange={() => {
              onChange(option.value);
            }}
            className="sr-only"
          />
          {option.text}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * What it costs, per month even if paid yearly (that's how it is compared), in the currency
 * you'd pay in (0.0.29: euros or dollars, the same number).
 */
function Price({ product, interval }: { readonly product: Product; readonly interval: Interval }) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const currency = useSaleCurrency();
  const price = PRICES[product][interval];
  return (
    <p className="flex items-baseline gap-1">
      <span className="text-2xl font-semibold tracking-tight" data-tabular>
        {f.price(interval === 'year' ? Math.round(price / 12) : price, currency)}
      </span>
      <span className="text-sm text-muted">
        {interval === 'year'
          ? t('price.perMonthYearly', { price: f.price(price, currency) })
          : t('price.perMonth')}
      </span>
    </p>
  );
}

function PlanCard({
  product,
  interval,
  current,
  action,
  badge,
}: {
  readonly product: Product;
  readonly interval: Interval;
  readonly current: boolean;
  readonly action: ReactNode;
  /** Instead of "Your plan": "From November 17", if it is the scheduled change. */
  readonly badge?: string | null;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const name = t(NAME_KEY[product]);
  const list: readonly Perk[] = PERKS[product];
  const perks = list.map((perk) =>
    typeof perk === 'string'
      ? t(perk)
      : 'themes' in perk
        ? t(perk.key, { count: perk.themes })
        : 'emojis' in perk
          ? t(perk.key, { count: perk.emojis })
          : 'stickers' in perk
            ? t(perk.key, { count: perk.stickers })
            : 'panels' in perk
              ? t(perk.key, { count: perk.panels })
              : t(perk.key, { size: f.fileSize(perk.bytes) }),
  );
  return (
    <section
      aria-label={name}
      // The plan you have, with light and a grey label (docs/08, Settings › Subscription):
      // the screen's violet is for the action, not for what is already yours.
      className={cn(
        'flex flex-1 flex-col gap-4 rounded-card p-5 shadow-raised',
        current ? 'bg-surface-hover' : 'bg-surface-raised',
      )}
    >
      <div className="flex items-center gap-2">
        <h4 className="text-lg font-semibold">{name}</h4>
        {current ? <Badge variant="outline">{t('card.yourPlan')}</Badge> : null}
        {!current && badge ? <Badge>{badge}</Badge> : null}
      </div>
      <Price product={product} interval={interval} />
      <ul className="flex flex-1 flex-col gap-2">
        {perks.map((perk) => (
          <li key={perk} className="flex items-start gap-2 text-sm text-secondary">
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
            {perk}
          </li>
        ))}
      </ul>
      {action}
    </section>
  );
}

/** The status of your paid subscription, in one sentence. */
function statusOf(t: T, f: Formatter, s: MySubscription): string {
  const plan = t(NAME_KEY[s.purchased ?? s.plan]);
  if (s.status === 'past_due') {
    // With a gift from the staff you don't go back to the free plan: the gift stays.
    return t(s.gift ? 'status.pastDueWithGift' : 'status.pastDue', {
      plan,
      date: date(f, s.pastDueUntil),
    });
  }
  if (!hasActivePayment(s)) return t('status.ended', { plan });
  if (s.cancelAtPeriodEnd || s.status === 'canceled') {
    return t('status.ends', { plan, date: date(f, s.currentPeriodEnd) });
  }
  return t(s.recurringInterval === 'year' ? 'status.renewsYearly' : 'status.renews', {
    date: date(f, s.currentPeriodEnd),
  });
}

/** The failed-charge notice: the only thing shown in alarm colour. */
function ChargeNotice({ text, action }: { readonly text: string; readonly action: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-card bg-danger/10 px-4 py-3 text-sm text-primary ring-1 ring-danger/40"
    >
      <CreditCard aria-hidden="true" className="size-4 shrink-0 text-danger-text" />
      <p className="min-w-0 flex-1">{text}</p>
      {action}
    </div>
  );
}

/** Settings › Subscription. */
export function SubscriptionSection() {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const { data: user } = useCurrentUser();
  const subscription = useSubscription((s) => s.subscription);
  const { data: billing } = useBilling(user?.isAnonymous === false);
  const payment = usePayment((s) => s.state);
  const portal = useOpenBillingPortal();
  const openServers = useGatewayStore((s) => s.servers);
  const [billingInterval, setBillingInterval] = useState<Interval>('month');
  const [redeemed, setRedeemed] = useState(false);
  const [managedTierGuildId, setManagedTierGuildId] = useState<string | null>(null);

  const plan = subscription?.plan ?? 'free';
  // What is paid and what is gifted go separately: managing and buying depend only on what is paid.
  const paid = hasActivePayment(subscription);
  const gift = subscription?.gift ?? null;
  const available = billing?.available ?? true;
  const anonymous = user?.isAnonymous === true;
  const withPass = (subscription?.overture ?? null) !== null;
  // One violet per screen: with the pass on sale, "Get your pass"; otherwise, upgrading.
  const passForSale = useCanBuyOverture(!anonymous);
  const error = payment.phase === 'error' ? payment.error : portal.error;
  const includedTierIn =
    paid && subscription?.purchased === 'pro' && subscription.boostedGuildId !== null
      ? (openServers.find((x) => x.id === subscription.boostedGuildId)?.name ?? t('section.server'))
      : null;
  const managedTierRow = billing?.servers.find((x) => x.guildId === managedTierGuildId) ?? null;

  const updatePayment = (
    <Button
      variant="secondary"
      size="sm"
      disabled={portal.isPending || !available}
      onClick={() => {
        portal.mutate();
      }}
    >
      {portal.isPending ? t('section.opening') : t('pastDue.update')}
    </Button>
  );

  return (
    <div className="flex flex-col gap-6">
      <LimitHere kind="purchases" />
      <div data-setting="plan" className="flex flex-col gap-1">
        <p className="text-base">
          <SafeTrans
            t={t}
            i18nKey="section.yourPlan"
            values={{ plan: t(NAME_KEY[plan]) }}
            components={{ strong: <span className="font-semibold" /> }}
          />
        </p>
        {withPass ? (
          <p className="text-sm text-muted">{t('overture.planWithPass')}</p>
        ) : gift?.plan === plan ? (
          <p className="text-sm text-muted">{giftText(t, f, gift)}</p>
        ) : null}
        {/* What is paid and alive is told by its management, below; here, only that it ended. */}
        {subscription?.purchased && !paid && !gift ? (
          <p className="text-sm text-muted">{statusOf(t, f, subscription)}</p>
        ) : null}
      </div>

      {subscription?.status === 'past_due' ? (
        <ChargeNotice text={statusOf(t, f, subscription)} action={updatePayment} />
      ) : null}

      {anonymous ? null : <MyOverturePass />}
      {anonymous ? null : <OverturePurchaseCard />}

      {anonymous ? (
        <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-5 shadow-raised">
          <p className="text-base text-secondary">{t('section.guest')}</p>
          <Button asChild className="self-start" onClick={closeSettings}>
            <Link to="/auth/register">{t('section.claimMyAccount')}</Link>
          </Button>
        </div>
      ) : null}

      {/* With the pass you already have Pro for as long as Klang exists: plans improve nothing. */}
      {withPass ? null : paid && subscription?.purchased ? (
        <div data-setting="manage">
          <TermManagement
            guildId={null}
            serverName={null}
            products={['plus', 'pro']}
            current={{ product: subscription.purchased, interval: subscription.recurringInterval }}
            status={subscription.status}
            periodEnd={subscription.currentPeriodEnd}
            pendingChange={subscription.pendingChange}
            includedTierIn={includedTierIn}
          />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h4 className="text-xs font-medium text-muted">{t('section.plansForYou')}</h4>
            <IntervalPicker value={billingInterval} onChange={setBillingInterval} />
          </div>
          <div className="flex gap-3 max-md:flex-col">
            {(['plus', 'pro'] as const).map((product) => (
              <PlanCard
                key={product}
                product={product}
                interval={billingInterval}
                current={plan === product}
                action={
                  plan === product ? null : (
                    <Button
                      variant={product === 'pro' && !passForSale ? 'primary' : 'outline'}
                      disabled={
                        anonymous ||
                        !available ||
                        payment.phase === 'opening' ||
                        // With a gifted Pro, Plus improves nothing.
                        (plan === 'pro' && product === 'plus')
                      }
                      onClick={() => {
                        void pay(
                          { product: product, interval: billingInterval },
                          {
                            stepAside: closeSettings,
                            restore: () => {
                              openSettings('subscription');
                            },
                          },
                        );
                      }}
                    >
                      {t('card.upgradeTo', { plan: t(NAME_KEY[product]) })}
                    </Button>
                  )
                }
              />
            ))}
          </div>
          {plan === 'free' ? (
            <p className="text-sm text-muted">
              {t('section.whatIsFree', { size: f.fileSize(25 * MB) })}
            </p>
          ) : gift?.until ? (
            <p className="text-sm text-muted">{t('section.whenGiftEnds')}</p>
          ) : null}
          {!available ? (
            <p className="text-sm text-muted">{t('section.paymentsDisabled')}</p>
          ) : null}
          {payment.phase === 'paid' && plan === 'free' ? (
            <p role="status" className="text-sm text-secondary">
              {t('section.paymentComplete')}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-danger-text">
              {t(purchaseErrorKey(error))}
            </p>
          ) : null}
        </div>
      )}

      {/* After redeeming it stays: the plan changes through the gateway and the "Done" would only show for an instant. */}
      {!anonymous && (plan === 'free' || redeemed) ? (
        <RedeemGiftCode
          onRedeemed={() => {
            setRedeemed(true);
          }}
        />
      ) : null}

      {/* The included Tier 1 comes with a paid Pro: a gifted one doesn't bring it (docs/02). */}
      {paid && subscription?.purchased === 'pro' && !withPass ? (
        <IncludedTier subscription={subscription} />
      ) : null}

      {billing && billing.servers.length > 0 ? (
        <div data-setting="tier" className="flex flex-col gap-2">
          <h4 className="text-xs font-medium text-muted">{t('section.serversYouUpgrade')}</h4>
          <ul className="flex flex-col">
            {billing.servers.map((s) => (
              <li key={s.guildId} className="flex items-center gap-3 rounded-ui px-3 py-2">
                <Gem aria-hidden="true" className="size-4 shrink-0 text-muted" />
                <span className="min-w-0 flex-1 truncate text-base">
                  {s.guildName ?? t('section.server')}
                </span>
                <span className="text-sm text-secondary">
                  {t(NAME_KEY[s.tier === 2 ? 'tier2' : 'tier1'])}
                </span>
                <span className="text-sm text-muted max-sm:hidden">
                  {s.status === 'past_due'
                    ? t('section.tierPaymentPending', { date: date(f, s.pastDueUntil) })
                    : s.cancelAtPeriodEnd || s.status === 'canceled'
                      ? t('section.tierEnds', { date: date(f, s.currentPeriodEnd) })
                      : s.pendingChange
                        ? t('manage.pendingServer', {
                            date: date(f, s.pendingChange.since),
                            plan: t(`manage.term.${s.pendingChange.interval}`, {
                              plan: t(NAME_KEY[s.pendingChange.product]),
                            }),
                          })
                        : t('section.tierRenews', { date: date(f, s.currentPeriodEnd) })}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={t('manage.serverTitle', {
                    server: s.guildName ?? t('section.server'),
                  })}
                  onClick={() => {
                    setManagedTierGuildId(s.guildId);
                  }}
                >
                  {t('manage.manageTier')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {managedTierRow ? (
        <ManageTierDialog
          subscription={managedTierRow}
          onClose={() => {
            setManagedTierGuildId(null);
          }}
        />
      ) : null}
    </div>
  );
}

/** What is confirmed before doing it: switching to another term or cancelling the renewal. */
type ToConfirm =
  { readonly kind: 'change'; readonly target: BillingTerm } | { readonly kind: 'cancel' };

/**
 * Change, cancel or resume what you pay for, without leaving Klang (docs/06, changing
 * plans): your plan or the tier you pay for in a server. Each change says beforehand what
 * happens, when and how much is charged, with the same rules the API applies (`decidePlanChange`).
 */
function TermManagement({
  guildId,
  serverName,
  products,
  current,
  status,
  periodEnd,
  pendingChange,
  includedTierIn,
  tierByOtherMeans = 0,
}: {
  /** null: your plan. Otherwise, the tier's server. */
  readonly guildId: string | null;
  /** The server's name, for a tier's texts. */
  readonly serverName: string | null;
  readonly products: readonly ['plus', 'pro'] | readonly ['tier1', 'tier2'];
  readonly current: BillingTerm;
  readonly status: SubscriptionStatus;
  readonly periodEnd: string | null;
  readonly pendingChange: PendingChange | null;
  /** Pro: the server with its included Tier 1, which loses it when going down to Plus or ending. */
  readonly includedTierIn: string | null;
  /** A tier: the one the server would have without yours (a pass, a Pro, a gift, someone else). */
  readonly tierByOtherMeans?: 0 | 1 | 2;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const [billingInterval, setBillingInterval] = useState<Interval>(current.interval);
  const [toConfirm, setToConfirm] = useState<ToConfirm | null>(null);
  const { change, cancel, resume, undo } = useManageSubscription(guildId);
  // A change now asks Stripe what it would charge (a discount code changes it, 0.0.30).
  const previewed =
    toConfirm?.kind === 'change' && decidePlanChange(current, toConfirm.target).kind === 'now'
      ? toConfirm.target
      : null;
  const preview = useChangePreview(guildId, previewed);
  const portal = useOpenBillingPortal();
  const currency = useSaleCurrency();

  const cancelled = status === 'canceled';
  const pastDue = status === 'past_due';
  const busy = change.isPending || cancel.isPending || resume.isPending || undo.isPending;
  const error = change.error ?? cancel.error ?? resume.error ?? undo.error ?? portal.error;
  const forServer = guildId !== null;

  const nameOf = (term: BillingTerm) =>
    t(`manage.term.${term.interval}`, { plan: t(NAME_KEY[term.product]) });
  const priceOf = (term: BillingTerm) =>
    t(`manage.pricePerPeriod.${term.interval}`, {
      price: f.price(PRICES[term.product][term.interval], currency),
    });
  const levelOf = (product: Product) => (product === 'tier2' ? 2 : 1);
  /** Paying for that tier adds nothing to the server: it already has it by other means. */
  const alreadyHasIt = (target: BillingTerm) =>
    serverName !== null && tierByOtherMeans >= levelOf(target.product)
      ? t('manage.confirm.alreadyHasOtherWay', {
          server: serverName,
          tier: t(NAME_KEY[target.product]),
        })
      : null;
  const losesIncludedTier = (target: BillingTerm | null) =>
    current.product === 'pro' && includedTierIn !== null && target?.product !== 'pro';

  const line = pastDue
    ? null
    : cancelled
      ? forServer
        ? t('section.tierEnds', { date: date(f, periodEnd) })
        : t('status.ends', { plan: t(NAME_KEY[current.product]), date: date(f, periodEnd) })
      : pendingChange
        ? t(forServer ? 'manage.pendingServer' : 'manage.pending', {
            date: date(f, pendingChange.since),
            plan: nameOf(pendingChange),
          })
        : forServer
          ? t('section.tierRenews', { date: date(f, periodEnd) })
          : t(current.interval === 'year' ? 'status.renewsYearly' : 'status.renews', {
              date: date(f, periodEnd),
            });

  const decisions = products.map((product) => {
    const target: BillingTerm = { product: product, interval: billingInterval };
    return { target, decision: decidePlanChange(current, target) };
  });
  const hint = cancelled
    ? t('manage.resumeToChange')
    : pastDue
      ? t('manage.payToChange')
      : decisions.some((d) => d.decision.kind === 'notPossible')
        ? t('manage.upgradeOnYearly')
        : t('section.changePlan');

  const confirmation = (() => {
    if (!toConfirm) return null;
    if (toConfirm.kind === 'cancel') {
      const plan = t(NAME_KEY[current.product]);
      const end = date(f, periodEnd);
      return {
        title: t('manage.confirm.cancelTitle'),
        texts: [
          serverName === null
            ? t('manage.confirm.cancelText', { plan, date: end })
            : t('manage.confirm.cancelTextServer', {
                server: serverName,
                plan,
                date: end,
              }),
          losesIncludedTier(null)
            ? t('manage.confirm.losesIncludedTier', { server: includedTierIn })
            : null,
          serverName !== null && tierByOtherMeans > 0
            ? t('manage.confirm.keepsOtherWay', {
                server: serverName,
                tier: t(NAME_KEY[tierByOtherMeans === 2 ? 'tier2' : 'tier1']),
              })
            : null,
        ],
        action: t('manage.cancel'),
        back: t('manage.confirm.keepPlan', { plan }),
        dangerous: true,
        run: () => cancel.mutateAsync(),
      };
    }
    const { target } = toConfirm;
    const plan = nameOf(target);
    if (decidePlanChange(current, target).kind === 'now') {
      // The estimate at once; Stripe's own when it arrives, if it's more than rounding away
      // (a discount code: Stripe discounts the prorated lines too).
      const estimate = approximateCharge(current, target, periodEnd);
      const exact = preview.data;
      const discounted = exact !== undefined && Math.abs(exact.amount - estimate) > 2;
      const amount = discounted
        ? f.price(exact.amount, exact.currency)
        : f.price(estimate, currency);
      const toYearly = target.interval !== current.interval;
      return {
        title: t('manage.confirm.nowTitle', { plan }),
        texts: [
          toYearly
            ? t('manage.confirm.yearlyText', {
                plan: t(NAME_KEY[target.product]),
                price: f.price(PRICES[target.product][target.interval], currency),
                amount,
                date: date(f, renewalAfterChange(current, target, periodEnd)),
              })
            : t('manage.confirm.nowText', {
                date: date(f, periodEnd),
                amount,
                price: priceOf(target),
              }),
          alreadyHasIt(target),
          discounted ? t('manage.confirm.withDiscount') : t('manage.confirm.exactAmount'),
        ],
        action: t('manage.confirm.nowAction', { plan }),
        back: undefined,
        dangerous: false,
        run: () => change.mutateAsync({ current, target }),
      };
    }
    const values = {
      current: nameOf(current),
      plan,
      date: date(f, periodEnd),
      price: priceOf(target),
    };
    return {
      title: t('manage.confirm.renewalTitle', { plan }),
      texts: [
        serverName === null
          ? t('manage.confirm.renewalText', values)
          : t('manage.confirm.renewalTextServer', { ...values, server: serverName }),
        losesIncludedTier(target)
          ? t('manage.confirm.losesIncludedTier', { server: includedTierIn })
          : null,
        alreadyHasIt(target),
        pendingChange ? t('manage.confirm.replaces') : null,
      ],
      action: t('manage.confirm.renewalAction'),
      back: undefined,
      dangerous: false,
      run: () => change.mutateAsync({ current, target }),
    };
  })();

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {line === null ? null : <p className="min-w-0 flex-1 text-sm text-muted">{line}</p>}
        {cancelled ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              resume.mutate();
            }}
          >
            {t('manage.resume')}
          </Button>
        ) : null}
        {pendingChange && !cancelled ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              undo.mutate();
            }}
          >
            {t('manage.undo')}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          disabled={portal.isPending}
          onClick={() => {
            portal.mutate();
          }}
        >
          {portal.isPending ? t('section.opening') : t('manage.paymentAndInvoices')}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* In a server, the dialog's title already says what it is. */}
        {forServer ? (
          <span />
        ) : (
          <h4 className="text-xs font-medium text-muted">{t('section.plansForYou')}</h4>
        )}
        <IntervalPicker value={billingInterval} onChange={setBillingInterval} />
      </div>
      <div className="flex gap-3 max-md:flex-col">
        {decisions.map(({ target, decision }) => {
          const isPending =
            pendingChange?.product === target.product &&
            pendingChange.interval === target.interval &&
            !cancelled;
          const label =
            target.product === current.product
              ? t(target.interval === 'year' ? 'manage.switchToYearly' : 'manage.switchToMonthly')
              : t('manage.switchTo', { plan: t(NAME_KEY[target.product]) });
          return (
            <PlanCard
              key={target.product}
              product={target.product}
              interval={target.interval}
              current={decision.kind === 'same'}
              badge={isPending ? t('manage.from', { date: date(f, pendingChange.since) }) : null}
              action={
                decision.kind === 'same' ? (
                  pendingChange && !cancelled ? (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        undo.mutate();
                      }}
                    >
                      {t('manage.keep', { plan: nameOf(current) })}
                    </Button>
                  ) : null
                ) : isPending ? null : (
                  <Button
                    variant={decision.kind === 'now' ? 'primary' : 'outline'}
                    disabled={cancelled || pastDue || busy || decision.kind === 'notPossible'}
                    onClick={() => {
                      setToConfirm({ kind: 'change', target });
                    }}
                  >
                    {label}
                  </Button>
                )
              }
            />
          );
        })}
      </div>
      <p className="text-sm text-muted">{hint}</p>
      {!cancelled && !pastDue ? (
        <div>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setToConfirm({ kind: 'cancel' });
            }}
          >
            {t('manage.cancel')}
          </Button>
        </div>
      ) : null}
      {error && !toConfirm ? (
        <p role="alert" className="text-sm text-danger-text">
          {t(manageErrorKey(error))}
        </p>
      ) : null}

      <ConfirmDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (!open) setToConfirm(null);
        }}
        title={confirmation?.title ?? ''}
        action={confirmation?.action ?? ''}
        dangerous={confirmation?.dangerous ?? false}
        pending={busy}
        error={
          (change.error ?? cancel.error) && toConfirm
            ? t(manageErrorKey(change.error ?? cancel.error))
            : null
        }
        {...(confirmation?.back === undefined ? {} : { cancelLabel: confirmation.back })}
        onConfirm={() => {
          void confirmation
            ?.run()
            .then(() => {
              setToConfirm(null);
            })
            .catch(() => {
              // The error is shown in the dialog.
            });
        }}
      >
        {confirmation?.texts.map((text) =>
          text === null ? null : (
            <p key={text} className="text-pretty">
              {text}
            </p>
          ),
        )}
      </ConfirmDialog>
    </div>
  );
}

/** The tier you pay for in a server, from Settings › Subscription. */
function ManageTierDialog({
  subscription,
  onClose,
}: {
  readonly subscription: ServerSubscription;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('subscription');
  const serverName = subscription.guildName ?? t('section.server');
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent title={t('manage.serverTitle', { server: serverName })} size="lg">
        <TermManagement
          guildId={subscription.guildId}
          serverName={serverName}
          products={['tier1', 'tier2']}
          current={{
            product: subscription.tier === 2 ? 'tier2' : 'tier1',
            interval: subscription.recurringInterval,
          }}
          status={subscription.status}
          periodEnd={subscription.currentPeriodEnd}
          pendingChange={subscription.pendingChange}
          includedTierIn={null}
          tierByOtherMeans={subscription.tierFromElsewhere}
        />
      </DialogContent>
    </Dialog>
  );
}

/** Pro: which server its Tier 1 goes to. */
function IncludedTier({ subscription }: { readonly subscription: MySubscription | null }) {
  const { t } = useTranslation('subscription');
  const servers = useGatewayStore((s) => s.servers);
  const apply = useApplyIncludedTier();
  const chosen = subscription?.boostedGuildId ?? null;

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="pb-2 text-xs font-medium text-muted">{t('includedTier.title')}</legend>
      {servers.length === 0 ? (
        <p className="text-sm text-muted">{t('includedTier.noServers')}</p>
      ) : (
        <div className="flex flex-col gap-1">
          {[{ id: null, name: t('includedTier.none') }, ...servers].map((server) => {
            const active = chosen === server.id;
            return (
              <label
                key={server.id ?? 'none'}
                className={cn(
                  'relative flex h-10 cursor-pointer items-center gap-3 rounded-ui px-3 transition-colors duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                  active ? 'bg-surface-selected' : 'hover:bg-surface-raised',
                )}
              >
                <input
                  type="radio"
                  name="included-tier"
                  checked={active}
                  disabled={apply.isPending}
                  onChange={() => {
                    apply.mutate(server.id);
                  }}
                  className="sr-only"
                />
                <span className="min-w-0 flex-1 truncate text-base">{server.name}</span>
                {active ? (
                  <span data-still-icons className="contents">
                    <Check aria-hidden="true" className="size-4 text-accent-text" />
                  </span>
                ) : null}
              </label>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

/** "Upgrade server": anyone inside can open it, not only whoever manages it. */
export function UpgradeServerDialog({
  server,
  open,
  onOpenChange,
  onReopen,
}: {
  readonly server: Server;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** When checkout finishes, since it was closed to make room for the payment dialog. */
  readonly onReopen: () => void;
}) {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const { data: user } = useCurrentUser();
  const subscription = useSubscription((s) => s.subscription);
  const { data: billing } = useBilling(open && user?.isAnonymous === false);
  const payment = usePayment((s) => s.state);
  const apply = useApplyIncludedTier();
  const [billingInterval, setBillingInterval] = useState<Interval>('month');

  const effective = effectiveTier(server);
  const anonymous = user?.isAnonymous === true;
  const available = billing?.available ?? true;
  const mine = billing?.servers.find((s) => s.guildId === server.id) ?? null;
  // The included Tier 1 comes with a paid Pro, not with one gifted by the staff.
  const isPro = subscription?.purchased === 'pro' && hasActivePayment(subscription);
  const yourTierHere = isPro && subscription.boostedGuildId === server.id;
  // Who gives it Tier 1 for life with their Overture Pass: it is shown in the server (docs/06).
  const fromOverture = useServerOvertureText(server.id, server.overture);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={t('upgradeServer.title')} size="lg">
        <div className="flex flex-col gap-5">
          <LimitHere kind="purchases" />
          <p className="text-base text-secondary">
            {effective === 0
              ? t('upgradeServer.free', { server: server.name })
              : server.tierExpiresAt
                ? t('upgradeServer.hasUntil', {
                    server: server.name,
                    tier: t(NAME_KEY[effective === 2 ? 'tier2' : 'tier1']),
                    date: date(f, server.tierExpiresAt),
                  })
                : t('upgradeServer.has', {
                    server: server.name,
                    tier: t(NAME_KEY[effective === 2 ? 'tier2' : 'tier1']),
                  })}
          </p>
          {fromOverture === null ? null : (
            <p className="-mt-3 text-sm text-muted text-pretty">{fromOverture}</p>
          )}

          {anonymous ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 text-sm text-secondary">{t('upgradeServer.guest')}</p>
              <Button asChild size="sm" variant="secondary">
                <Link to="/auth/register">{t('upgradeServer.claimMyAccount')}</Link>
              </Button>
            </div>
          ) : null}

          {/* If you already pay for it, it is managed right here: upgrade, downgrade, cancel. */}
          {mine ? (
            <>
              <p className="text-sm text-muted">{t('upgradeServer.alreadyUpgrading')}</p>
              <TermManagement
                guildId={server.id}
                serverName={server.name}
                products={['tier1', 'tier2']}
                current={{
                  product: mine.tier === 2 ? 'tier2' : 'tier1',
                  interval: mine.recurringInterval,
                }}
                status={mine.status}
                periodEnd={mine.currentPeriodEnd}
                pendingChange={mine.pendingChange}
                includedTierIn={null}
                tierByOtherMeans={mine.tierFromElsewhere}
              />
            </>
          ) : (
            <>
              <IntervalPicker value={billingInterval} onChange={setBillingInterval} />
              <div className="flex gap-3 max-md:flex-col">
                {(['tier1', 'tier2'] as const).map((product) => {
                  const level = product === 'tier1' ? 1 : 2;
                  return (
                    <PlanCard
                      key={product}
                      product={product}
                      interval={billingInterval}
                      current={effective === level}
                      action={
                        <Button
                          variant={product === 'tier2' ? 'primary' : 'outline'}
                          disabled={
                            anonymous ||
                            !available ||
                            payment.phase === 'opening' ||
                            effective >= level
                          }
                          onClick={() => {
                            void pay(
                              { product: product, interval: billingInterval, guildId: server.id },
                              {
                                stepAside: () => {
                                  onOpenChange(false);
                                },
                                restore: onReopen,
                              },
                            );
                          }}
                        >
                          {t('card.upgradeTo', { plan: t(NAME_KEY[product]) })}
                        </Button>
                      }
                    />
                  );
                })}
              </div>
            </>
          )}

          {isPro && effective < 1 && !yourTierHere ? (
            <div className="flex flex-wrap items-center gap-3 rounded-card bg-accent-soft px-4 py-3">
              <p className="min-w-0 flex-1 text-sm">{t('upgradeServer.withPro')}</p>
              <Button
                size="sm"
                variant="secondary"
                disabled={apply.isPending}
                onClick={() => {
                  apply.mutate(server.id);
                }}
              >
                {t('upgradeServer.giveIt')}
              </Button>
            </div>
          ) : null}
          {yourTierHere ? (
            <p className="text-sm text-muted">{t('upgradeServer.yourTierHere')}</p>
          ) : null}
          {!available ? (
            <p className="text-sm text-muted">{t('upgradeServer.paymentsDisabled')}</p>
          ) : null}
          {payment.phase === 'paid' && effective === 0 ? (
            <p role="status" className="text-sm text-secondary">
              {t('upgradeServer.paymentComplete')}
            </p>
          ) : null}
          {payment.phase === 'error' ? (
            <p role="alert" className="text-sm text-danger-text">
              {t(purchaseErrorKey(payment.error))}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The past-due notice, at the very top while the grace period lasts: it is the only thing
 * that can make you lose something without having done anything.
 */
export function PastDueNotice() {
  const { t } = useTranslation('subscription');
  const f = useFormatter();
  const subscription = useSubscription((s) => s.subscription);
  const portal = useOpenBillingPortal();
  if (subscription?.status !== 'past_due' || !hasActivePayment(subscription)) return null;
  return (
    <div className="px-2 pt-2">
      <ChargeNotice
        text={statusOf(t, f, subscription)}
        action={
          <Button
            size="sm"
            variant="secondary"
            disabled={portal.isPending}
            onClick={() => {
              portal.mutate();
            }}
          >
            {t('pastDue.update')}
          </Button>
        }
      />
    </div>
  );
}

/** How long the return waits before saying that maybe nothing was paid. */
const SLOW_RETURN_MS = 60_000;

/**
 * Where Stripe comes back to after a payment that had to leave the page (a bank's): the rest
 * finish inside the dialog. It waits for the change to arrive through the gateway (usually a
 * matter of a second) and then says so; if it takes a minute, it says that an unfinished
 * payment charges nothing, and where to try again.
 */
export function CheckoutComplete({
  serverId,
  pass,
}: {
  readonly serverId: string | null;
  /** The Overture Pass (`?overture=1`): what arrives is its number. */
  readonly pass: boolean;
}) {
  const { t } = useTranslation('subscription');
  const plan = useSubscription((s) => s.subscription?.plan ?? 'free');
  const passNumber = useSubscription((s) => s.subscription?.overture ?? null);
  const server = useGatewayStore((s) =>
    serverId === null ? null : (s.servers.find((x) => x.id === serverId) ?? null),
  );
  const [slow, setSlow] = useState(false);
  const ready = pass
    ? passNumber !== null
    : serverId === null
      ? plan !== 'free'
      : (server?.tier ?? 0) > 0;
  const tier = t(NAME_KEY[server?.tier === 2 ? 'tier2' : 'tier1']);
  const text = pass
    ? t('paymentDone.yourPass', { number: formatOvertureNumber(passNumber ?? 0) })
    : serverId === null
      ? t('paymentDone.youNowHave', { plan: t(NAME_KEY[plan]) })
      : server
        ? t('paymentDone.serverNowHas', { server: server.name, tier })
        : t('paymentDone.theServerNowHas', { tier });

  // A timer is a real effect: it only changes what the text says while waiting.
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => {
      setSlow(true);
    }, SLOW_RETURN_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [ready]);

  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div
        role="status"
        className="flex w-full max-w-sm flex-col items-center gap-4 rounded-overlay bg-surface-base p-8 text-center shadow-overlay"
      >
        <Gem
          aria-hidden="true"
          className={cn('size-8', ready ? 'text-accent-text' : 'text-muted')}
        />
        <h1 className="text-xl font-semibold text-balance">
          {ready ? t('paymentDone.complete') : t('paymentDone.activating')}
        </h1>
        <p className="text-base text-secondary text-pretty">
          {ready ? text : slow ? t('paymentDone.slow') : t('paymentDone.waiting')}
        </p>
        <Button asChild variant="secondary">
          {serverId === null ? (
            <Link to="/messages">{t('paymentDone.backToKlang')}</Link>
          ) : (
            <Link to="/servers/$guildId" params={{ guildId: serverId }}>
              {t('paymentDone.backToServer')}
            </Link>
          )}
        </Button>
      </div>
    </div>
  );
}

/**
 * A screen quality the plan doesn't allow: what unlocks it and how to get it, without
 * lecturing. In a server, upgrading it is for everyone who shares there; your account,
 * for you anywhere.
 */
export function QualityUpgradeDialog({
  quality,
  server,
  onClose,
}: {
  /** The name is painted here from the quality, in the current language. */
  readonly quality: { readonly quality: VideoQuality } | null;
  readonly server: Server | null;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('subscription');
  const [upgradingServer, setUpgradingServer] = useState(false);
  if (upgradingServer && server) {
    return (
      <UpgradeServerDialog
        server={server}
        open
        onOpenChange={(open) => {
          if (!open) {
            setUpgradingServer(false);
            onClose();
          }
        }}
        onReopen={() => {
          setUpgradingServer(true);
        }}
      />
    );
  }
  if (!quality) return null;
  const { plan, tier } = unlockedBy(quality.quality);
  const planName = t(NAME_KEY[plan]);
  const qualityName = t('quality.name', {
    height: quality.quality.height,
    fps: quality.quality.fps,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent title={t('quality.title')} size="sm">
        <div className="flex flex-col gap-5">
          <p className="text-base text-secondary text-pretty">
            {server
              ? t('quality.comesWithOrServer', {
                  quality: qualityName,
                  plan: planName,
                  tier,
                })
              : t('quality.comesWith', { quality: qualityName, plan: planName })}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant={server ? 'secondary' : 'primary'}
              onClick={() => {
                onClose();
                openSettings('subscription');
              }}
            >
              {t('quality.view', { plan: planName })}
            </Button>
            {server ? (
              <Button
                onClick={() => {
                  setUpgradingServer(true);
                }}
              >
                {t('quality.upgradeServer')}
              </Button>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

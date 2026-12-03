/**
 * Subscriptions on the client (docs/06): your plan, what you pay and how it's bought.
 *
 * The plan arrives in the READY and changes with `SUBSCRIPTION_UPDATE`; each server's tier
 * lives in the server of the gateway store (`GUILD_TIER_UPDATE`). There's no polling here:
 * buying opens Stripe's form (lib/checkout.ts) and the rest arrives by itself through the gateway.
 */
import {
  CURRENCY,
  ErrorCode,
  decidePlanChange,
  platform,
  type CheckoutStarted,
  type CreateCheckout,
  type Billing,
  type ChangePreview,
  type Currency,
  type MySubscription,
  type BillingTerm,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { ApiRequestError, api } from './api.js';
import { expectCelebration, cancelCelebration, onPaymentCompleted } from './celebration.js';
import {
  expectedPurchaseOf,
  loadStripeOnce,
  openCheckout,
  type CheckoutPurpose,
} from './checkout.js';
import { sellsPlans } from './instance.js';
import type { SettingsSection } from './settings-index.js';

interface SubscriptionState {
  /** Your individual subscription; null if you've never had one. */
  readonly subscription: MySubscription | null;
}

export const useSubscription = create<SubscriptionState>(() => ({ subscription: null }));

export const onSubscriptionReady = (subscription: MySubscription | null): void => {
  useSubscription.setState({ subscription });
};

/** The plan in force now, to paint limits: `free` without a subscription. */
export function usePlan() {
  return useSubscription((s) => s.subscription?.plan ?? 'free');
}

// --- Settings opened from anywhere ---

/** The Settings sections, so it can be opened at a given one (e.g. "Upgrade"). */
export type { SettingsSection };

interface SettingsState {
  readonly open: boolean;
  readonly section: SettingsSection;
  /**
   * The setting reached from the search box, to point it out (its `data-setting`). `vez`
   * changes with each search: picking the same one twice points it out again.
   */
  readonly highlighted: { readonly setting: string; readonly round: number } | null;
  /**
   * Wider while a theme is edited, so the editor's two columns fit (docs/08, themes): the
   * editor turns it on while it's mounted.
   */
  readonly wide: boolean;
}

export const useSettingsDialog = create<SettingsState>(() => ({
  open: false,
  section: 'profile',
  highlighted: null,
  wide: false,
}));

/** For what needs more room than a section (the theme editor), while it's on screen. */
export const setSettingsWide = (wide: boolean): void => {
  useSettingsDialog.setState({ wide });
};

/**
 * Without a section, the first one: your profile, which is what people come looking for most.
 * Subscription only exists where plans are sold: in a self-hosted install (docs/14), a link to it
 * (`/settings/subscription`, `/overture`, `/gift/…`) opens the first one.
 */
export const openSettings = (section: SettingsSection = 'profile', setting?: string): void => {
  const exists = section !== 'subscription' || sellsPlans();
  useSettingsDialog.setState({
    open: true,
    section: exists ? section : 'profile',
    highlighted: setting === undefined || !exists ? null : { setting, round: performance.now() },
  });
};
export const closeSettings = (): void => {
  useSettingsDialog.setState({ open: false });
};

// --- The API ---

export const BILLING_KEY = ['billing'] as const;

export function useBilling(enabled = true) {
  return useQuery({
    queryKey: BILLING_KEY,
    queryFn: () => api.get<Billing>('/api/v1/billing'),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * The currency prices are shown in (0.0.29, S2): the one you'll pay in, as the API says
 * (`Billing.currency`: what you already pay Stripe in, or your country's), or the reference one
 * while it isn't known. The same number in both (4,99 € and $4.99).
 */
export function useSaleCurrency(enabled = true): Currency {
  const { data } = useBilling(enabled);
  return data?.currency ?? CURRENCY;
}

/**
 * Takes you to Stripe's customer portal (it can't be embedded): the card, the invoices and
 * paying what's due. In the browser it opens in another tab, prepared in the same click
 * (otherwise the popup blocker stops it), and this one stays where it was: the change arrives
 * through the gateway. On desktop, the app sends outside links to the system browser.
 */
async function goToPortal(requestUrl: () => Promise<{ url: string }>): Promise<void> {
  if (platform.isDesktop()) {
    const { url } = await requestUrl();
    window.location.assign(url);
    return;
  }
  const tab = window.open('', '_blank');
  try {
    const { url } = await requestUrl();
    if (tab) {
      tab.opener = null;
      tab.location.href = url;
    } else {
      window.location.assign(url);
    }
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** Where the payment is. It lives outside the components: they close while paying. */
export type PaymentState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'opening' }
  | { readonly phase: 'paid' }
  | { readonly phase: 'error'; readonly error: unknown };

export const usePayment = create<{ readonly state: PaymentState }>(() => ({
  state: { phase: 'idle' },
}));

/**
 * The dialog that opens a payment: the payment has a dialog of its own (Stripe's form,
 * components/checkout-dialog.tsx), so the one that opens it closes while paying (`stepAside`)
 * and comes back at the end, paid or not (`restore`).
 */
export interface PaymentDialog {
  readonly stepAside: () => void;
  readonly restore: () => void;
}

/**
 * The payment, inside the app: Klang's payment dialog with Stripe's card fields in it
 * (lib/checkout.ts), styled with the theme in use. The card details go from those fields to
 * Stripe without going through us, and the plan change arrives through the gateway as always.
 */
export function pay(order: CreateCheckout, dialog: PaymentDialog): Promise<void> {
  return payWithStripe(
    () => api.post<CheckoutStarted>('/api/v1/billing/checkout', order),
    dialog,
    order.guildId === undefined
      ? { kind: 'plan', product: order.product }
      : { kind: 'server', product: order.product, guildId: order.guildId },
  );
}

/** The same with another way of requesting the payment (the Overture Pass: lib/overture.ts). */
export async function payWithStripe(
  requestCheckout: () => Promise<CheckoutStarted>,
  dialog: PaymentDialog,
  /** What's being paid for: the dialog's title, and what's celebrated when it arrives. */
  purpose: CheckoutPurpose,
): Promise<void> {
  usePayment.setState({ state: { phase: 'opening' } });
  expectCelebration(expectedPurchaseOf(purpose));
  try {
    // Stripe.js downloads while the API creates the session: neither waits for the other.
    const [{ clientSecret }, stripe] = await Promise.all([requestCheckout(), loadStripeOnce()]);
    dialog.stepAside();
    const paid = await openCheckout({ stripe, clientSecret, purpose });
    usePayment.setState({ state: paid ? { phase: 'paid' } : { phase: 'idle' } });
    if (paid) onPaymentCompleted();
    else cancelCelebration();
  } catch (error) {
    usePayment.setState({ state: { phase: 'error', error } });
    cancelCelebration();
  }
  dialog.restore();
}

export function useOpenBillingPortal() {
  return useMutation({
    mutationFn: () => goToPortal(() => api.post<{ url: string }>('/api/v1/billing/portal')),
  });
}

/**
 * Managing what you pay from Klang (docs/06, changing plans): your plan (`guildId` null) or
 * the tier you pay for in a server. The API returns your billing already changed and it's
 * painted at once; the plan also arrives through the gateway, as always.
 *
 * An upgrade is celebrated like a purchase: it's charged at the moment and the new one is
 * already yours.
 */
export function useManageSubscription(guildId: string | null) {
  const queryClient = useQueryClient();
  const base =
    guildId === null
      ? '/api/v1/billing/subscription'
      : `/api/v1/billing/guilds/${guildId}/subscription`;
  const onDone = (billing: Billing) => {
    queryClient.setQueryData(BILLING_KEY, billing);
    if (guildId === null) useSubscription.setState({ subscription: billing.subscription });
  };
  const change = useMutation({
    mutationFn: ({ target }: { readonly current: BillingTerm; readonly target: BillingTerm }) =>
      api.put<Billing>(base, target),
    onMutate: ({ current, target }) => {
      if (decidePlanChange(current, target).kind !== 'now') return;
      expectCelebration(guildId === null ? { kind: 'plan' } : { kind: 'server', guildId }, true);
    },
    onSuccess: onDone,
    onError: () => {
      cancelCelebration();
    },
  });
  const cancel = useMutation({
    mutationFn: () => api.post<Billing>(`${base}/cancel`),
    onSuccess: onDone,
  });
  const resume = useMutation({
    mutationFn: () => api.post<Billing>(`${base}/resume`),
    onSuccess: onDone,
  });
  const undo = useMutation({
    mutationFn: () => api.delete<Billing>(`${base}/pending-change`),
    onSuccess: onDone,
  });
  return { change, cancel, resume, undo };
}

/**
 * What Stripe would charge now for a change applied now (0.0.30, `GET …/preview`), while its
 * confirmation is open (`target` null: nothing is asked). The confirmation shows
 * `approximateCharge` at once and this when it arrives, if it's different (a discount code):
 * no one waits for it. A failure leaves the estimate.
 */
export function useChangePreview(guildId: string | null, target: BillingTerm | null) {
  const base =
    guildId === null
      ? '/api/v1/billing/subscription'
      : `/api/v1/billing/guilds/${guildId}/subscription`;
  return useQuery({
    queryKey: ['billing', 'preview', guildId, target?.product, target?.interval],
    queryFn: () =>
      api.get<ChangePreview>(
        `${base}/preview?${new URLSearchParams({
          product: target?.product ?? '',
          interval: target?.interval ?? '',
        }).toString()}`,
      ),
    enabled: target !== null,
    staleTime: 30_000,
    retry: false,
  });
}

/**
 * Why a change didn't go through, as a key of the `subscription` namespace: what the API says
 * in `details.reason`, or the buying one if it's something else. The reasons are the API's
 * (`details.reason`), so they're mapped to their i18n keys explicitly. `otherCurrency` (Polar's
 * sandbox) isn't said since 0.0.29; one the web doesn't know reads as `other`.
 */
const REASON_KEY = {
  canceled: 'canceled',
  unpaid: 'unpaid',
  upgradeAndShorten: 'upgradeAndShorten',
  otherFamily: 'otherFamily',
  previousProvider: 'previousProvider',
  paymentFailed: 'paymentFailed',
  withPass: 'withPass',
} as const;

function isReason(value: unknown): value is keyof typeof REASON_KEY {
  return typeof value === 'string' && Object.hasOwn(REASON_KEY, value);
}

export function manageErrorKey(
  error: unknown,
): `manage.errors.${(typeof REASON_KEY)[keyof typeof REASON_KEY] | 'billing' | 'other'}` {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED) {
      const reason = (error.details as { reason?: unknown } | null | undefined)?.reason;
      if (isReason(reason)) return `manage.errors.${REASON_KEY[reason]}`;
    }
    if (error.code === ErrorCode.BILLING_PROVIDER_ERROR) return 'manage.errors.billing';
  }
  return 'manage.errors.other';
}

export function useApplyIncludedTier() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (guildId: string | null) => api.put('/api/v1/billing/boost', { guildId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: BILLING_KEY }),
  });
}

/**
 * What someone is told when buying doesn't go through: the text's key in the `subscription`
 * namespace, translated when painting (so it changes with the language).
 */
export function purchaseErrorKey(
  error: unknown,
):
  | 'errors.unclaimedAccount'
  | 'errors.alreadySubscribed'
  | 'errors.unavailable'
  | 'errors.couldNotOpen' {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.ACCOUNT_NOT_CLAIMED) return 'errors.unclaimedAccount';
    if (error.code === ErrorCode.ALREADY_SUBSCRIBED) return 'errors.alreadySubscribed';
    if (error.code === ErrorCode.SERVICE_UNAVAILABLE) return 'errors.unavailable';
  }
  return 'errors.couldNotOpen';
}

/** Whether an API error is a plan limit (to offer upgrading). */
export function isPlanLimit(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === ErrorCode.PLAN_LIMIT_REACHED;
}

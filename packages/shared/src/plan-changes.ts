/**
 * Changing plan without leaving Klang (docs/06, changing plans): which changes are
 * offered, when each one applies and how much is charged on the spot. The API uses it to
 * decide and the web to explain it before confirming, so both say the same.
 *
 * The rules:
 * - **Upgrading** (Plus → Pro, Tier 1 → Tier 2) applies now: the difference is charged for
 *   what's left of the period and the new one is yours from that moment.
 * - **Going from monthly to yearly** is now too: the year starts today and is charged
 *   whole, minus what wasn't used of the month.
 * - **Downgrading or going from yearly to monthly** waits for the renewal: what's paid is
 *   enjoyed until the end, without refunding anything, and that day it changes. Until then
 *   it can be undone.
 * - **Upgrading and shortening at once** (Plus yearly → Pro monthly) isn't offered: it
 *   would mean refunding a year to charge a month. You upgrade on yearly.
 * - Never from one family to another: a plan of yours doesn't turn into a server's tier.
 */
import { z } from 'zod';

import {
  INTERVALS,
  PRICES,
  isServerProduct,
  type Interval,
  type Product,
} from './subscriptions.js';

/** What's paid: what and how often. */
export interface BillingTerm {
  readonly product: Product;
  readonly interval: Interval;
}

/**
 * Why a subscription change isn't allowed (`details.reason`): the web explains each one.
 * - `previousProvider` (0.0.29): a subscription paid through Polar is read-only history.
 * - `paymentFailed` (0.0.29): Stripe couldn't charge an upgrade (the card was declined or asked
 *   for an authentication): nothing changed; the card is fixed in the portal.
 * - `otherCurrency`: only Polar's sandbox ever said it. A Stripe customer pays in one currency
 *   and every price has both (S2, docs/06), so a change never moves currency.
 */
export type SubscriptionChangeRefusal =
  | 'canceled'
  | 'unpaid'
  | 'upgradeAndShorten'
  | 'otherFamily'
  | 'otherCurrency'
  | 'withPass'
  | 'previousProvider'
  | 'paymentFailed';

export type PlanChangeDecision =
  | { readonly kind: 'same' }
  /** Applies now and the difference is charged (`approximateCharge`). */
  | { readonly kind: 'now' }
  /** Applies on renewal, charging nothing until then. */
  | { readonly kind: 'atRenewal' }
  | { readonly kind: 'notPossible'; readonly reason: 'otherFamily' | 'upgradeAndShorten' };

const LEVEL: Record<Product, number> = { plus: 1, pro: 2, tier1: 1, tier2: 2 };
const DURATION: Record<Interval, number> = { month: 1, year: 2 };

export function decidePlanChange(current: BillingTerm, target: BillingTerm): PlanChangeDecision {
  if (isServerProduct(current.product) !== isServerProduct(target.product)) {
    return { kind: 'notPossible', reason: 'otherFamily' };
  }
  const level = LEVEL[target.product] - LEVEL[current.product];
  const duration = DURATION[target.interval] - DURATION[current.interval];
  if (level === 0 && duration === 0) return { kind: 'same' };
  if (level > 0) {
    return duration < 0 ? { kind: 'notPossible', reason: 'upgradeAndShorten' } : { kind: 'now' };
  }
  if (level === 0 && duration > 0) return { kind: 'now' };
  return { kind: 'atRenewal' };
}

/** The start of the period that ends at `end`: a month or a year earlier, in the calendar. */
function periodStart(end: number, interval: Interval): number {
  const date = new Date(end);
  if (interval === 'year') date.setUTCFullYear(date.getUTCFullYear() - 1);
  else date.setUTCMonth(date.getUTCMonth() - 1);
  return date.getTime();
}

/**
 * What Stripe charges on the spot for a `now` change, in cents (0.0.29; Polar's was the same
 * calculation). Stripe prorates by the second (`proration_behavior: always_invoice`): what wasn't
 * used of the current price is discounted and the new one is charged for what's left of the
 * period or, if it changes to yearly, the whole year (the period starts again). Prices include
 * their tax (`tax_behavior: inclusive`), so the country doesn't change the total. Checked against
 * Stripe's own preview and the real invoice in test mode (manage-subscription-live.test.ts): a
 * cent or two apart at most, from rounding each line separately.
 */
export function approximateCharge(
  current: BillingTerm,
  target: BillingTerm,
  periodEnd: string | null,
  now = Date.now(),
): number {
  const newPrice = PRICES[target.product][target.interval];
  const end = periodEnd === null ? Number.NaN : Date.parse(periodEnd);
  if (!Number.isFinite(end) || end <= now) {
    return current.interval === target.interval ? 0 : newPrice;
  }
  const start = periodStart(end, current.interval);
  const remaining = Math.min(1, Math.max(0, (end - now) / (end - start)));
  const unused = PRICES[current.product][current.interval] * remaining;
  const charge =
    current.interval === target.interval ? newPrice * remaining - unused : newPrice - unused;
  return Math.max(0, Math.round(charge));
}

/**
 * When it will renew after a `now` change: the same as before if the interval doesn't
 * change; if it goes yearly, one year from today (the period starts again).
 */
export function renewalAfterChange(
  current: BillingTerm,
  target: BillingTerm,
  periodEnd: string | null,
  now = Date.now(),
): string | null {
  if (current.interval === target.interval) return periodEnd;
  const date = new Date(now);
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  return date.toISOString();
}

/** PUT /api/v1/billing/subscription: your plan changes to another. */
export const changePlanSchema = z.object({
  product: z.enum(['plus', 'pro']),
  interval: z.enum(INTERVALS),
});
export type ChangePlan = z.infer<typeof changePlanSchema>;

/** PUT /api/v1/billing/guilds/:guildId/subscription: the tier you pay for in a server. */
export const changeTierSchema = z.object({
  product: z.enum(['tier1', 'tier2']),
  interval: z.enum(INTERVALS),
});
export type ChangeTier = z.infer<typeof changeTierSchema>;

/**
 * GET …/subscription/preview (Klang 0.0.30): what Stripe would charge right now for a change to
 * `product` and `interval`, tax included. The confirmation shows `approximateCharge` at once and
 * this when it arrives, if it's different: with a discount code, Stripe discounts the prorated
 * lines too, and the list prices aren't what's charged. 0 for a change that charges nothing now.
 */
export interface ChangePreview {
  /** In cents of `currency`: the invoice's amount due. */
  readonly amount: number;
  /** Lower case, as Stripe says it (`eur`). */
  readonly currency: string;
}

/**
 * What discount codes take off, as the staff panel shows it (Klang 0.0.31, docs/06, "Los
 * descuentos en el panel"): the MRR without what the codes discount, and the code's line on a
 * payment whose discount Stripe put inside the prorated lines.
 *
 * Pure: everything comes from what Stripe already returns (a subscription's `discounts` with
 * their coupon, an invoice's lines), so it's tested without the network
 * (stripe-discounts.test.ts). Nothing here runs on a person's path: only the panel reads it.
 */
import type Stripe from 'stripe';

/** A coupon, as the discount math needs it. */
export interface CouponTerms {
  /** 0-100, or null if it takes off an amount. */
  readonly percentOff: number | null;
  /** In cents of `currency`, or null if it takes off a percentage. */
  readonly amountOff: number | null;
  /** The currency of `amountOff`, lower case. */
  readonly currency: string | null;
  /** `amountOff` in other currencies (`currency_options`), lower case, when Stripe gave them. */
  readonly currencyOptions?: Readonly<Record<string, number>>;
  readonly duration: 'once' | 'repeating' | 'forever' | (string & {});
}

/** A discount applied to a subscription: its coupon and, for "for N months", when it ends. */
export interface SubscriptionDiscount {
  readonly coupon: CouponTerms;
  /** In milliseconds; null if it doesn't end (`forever`, `once`). */
  readonly end: number | null;
}

/** A subscription's discounts and the start of the period it's in (ms). */
export interface SubscriptionDiscounts {
  readonly periodStart: number;
  readonly discounts: readonly SubscriptionDiscount[];
}

/** What a coupon takes off an amount in `currency` (0 if it has nothing for that currency). */
function offOf(coupon: CouponTerms, amount: number, currency: string): number {
  if (coupon.percentOff !== null) return Math.round((amount * coupon.percentOff) / 100);
  if (coupon.amountOff === null) return 0;
  if (coupon.currency?.toLowerCase() === currency.toLowerCase()) return coupon.amountOff;
  return coupon.currencyOptions?.[currency.toLowerCase()] ?? 0;
}

/**
 * What a recurring charge of `amount` (cents of `currency`, the list price of the period)
 * comes to with its subscription's discounts: what's really charged for the period it's in.
 *
 * - A `once` code is a one-off (Stripe takes it off the first invoice and then off the
 *   subscription): it isn't recurring revenue, so it doesn't count.
 * - A "for N months" code counts while it covered the start of the current period: a monthly
 *   Plus with a 3-month code is discounted in its first three periods and not after; a yearly
 *   one paid within those months is discounted the whole year, because that's what was paid.
 * - Several discounts go one after the other, each over what's left; never below 0.
 */
export function discountedCharge(
  amount: number,
  currency: string,
  subscription: SubscriptionDiscounts,
): number {
  let left = amount;
  for (const { coupon, end } of subscription.discounts) {
    if (coupon.duration === 'once') continue;
    if (end !== null && end <= subscription.periodStart) continue;
    left = Math.max(0, left - offOf(coupon, left, currency));
  }
  return left;
}

/** A coupon as Stripe gives it, in our shape; null if it isn't expanded. */
export function couponTermsOf(
  coupon: string | Stripe.Coupon | null | undefined,
): CouponTerms | null {
  if (coupon == null || typeof coupon === 'string') return null;
  const options = coupon.currency_options;
  return {
    percentOff: coupon.percent_off,
    amountOff: coupon.amount_off,
    currency: coupon.currency,
    ...(options === undefined
      ? {}
      : {
          currencyOptions: Object.fromEntries(
            Object.entries(options).map(([currency, option]) => [
              currency.toLowerCase(),
              option.amount_off,
            ]),
          ),
        }),
    duration: coupon.duration,
  };
}

/**
 * A subscription's discounts as `discountedCharge` reads them, from the subscription Stripe
 * returns with `discounts.source.coupon` expanded. Only the subscription's own (the ones a code
 * typed at the Checkout leaves); a discount on one of its items isn't read. Null if it has none.
 */
export function subscriptionDiscountsOf(
  subscription: Stripe.Subscription,
): SubscriptionDiscounts | null {
  const discounts = subscription.discounts.flatMap((discount) => {
    if (typeof discount === 'string') return [];
    const coupon = couponTermsOf(discount.source.coupon);
    return coupon === null
      ? []
      : [{ coupon, end: discount.end === null ? null : discount.end * 1000 }];
  });
  if (discounts.length === 0) return null;
  const item = subscription.items.data[0];
  return { periodStart: (item?.current_period_start ?? subscription.start_date) * 1000, discounts };
}

/**
 * Coupons with an amount off in a currency that isn't theirs, without `currency_options`: the
 * list can't expand that deep, so they're read apart (`coupons.retrieve`). Rare: a code made in
 * euros with a dollar amount too.
 */
export function couponsMissingCurrency(subscription: Stripe.Subscription): readonly string[] {
  return subscription.discounts.flatMap((discount) => {
    if (typeof discount === 'string') return [];
    const coupon = discount.source.coupon;
    if (coupon == null || typeof coupon === 'string') return [];
    return coupon.amount_off !== null &&
      coupon.currency?.toLowerCase() !== subscription.currency.toLowerCase() &&
      coupon.currency_options === undefined
      ? [coupon.id]
      : [];
  });
}

// --- A payment's discount ---

/** What the panel says a code took off a payment (`AdminPayment.discount`). */
export interface PaymentDiscount {
  /** Tax included, in cents of the invoice's currency. */
  readonly amount: number;
  /** The codes typed (empty if the team applied a coupon without a code). */
  readonly codes: readonly string[];
  /**
   * Part of it was inside the prorated lines of a change of plan, where Stripe doesn't say it:
   * worked out from those lines (to a cent).
   */
  readonly prorated: boolean;
}

/** An invoice line, as the prorated discount needs it. */
export interface DiscountedLine {
  /** What the line charges (negative for the unused time it gives back), discount included. */
  readonly amount: number;
  readonly proration: boolean;
  /** The discounts Stripe lists on it; on a prorated line, with 0: the price already has it. */
  readonly discountAmounts: readonly { readonly discount: string; readonly amount: number }[];
  /** The list price of one unit for a whole period, if it's one of ours (an amount off needs it). */
  readonly unitAmount: number | null;
}

/**
 * What a discount took off one prorated line, which Stripe charges already discounted and lists
 * with a 0 (seen in test mode, 0.0.31: a 20 % code over an upgrade from Plus to Pro gives the
 * lines −399 and 799, not −499 and 999, and `total_discount_amounts` 0). The line was
 * `price × fraction` before the code: from what it charges, `amount × p / (100 − p)` for a
 * percentage and `amount × off / (price − off)` for an amount. Rounded to the cent; nothing if
 * the code took it all (100 %: the line is 0 and says nothing of the price).
 */
export function proratedOff(line: DiscountedLine, coupon: CouponTerms, currency: string): number {
  if (coupon.percentOff !== null) {
    return coupon.percentOff >= 100
      ? 0
      : Math.round((line.amount * coupon.percentOff) / (100 - coupon.percentOff));
  }
  const off = offOf(coupon, line.unitAmount ?? 0, currency);
  if (line.unitAmount === null || off <= 0 || off >= line.unitAmount) return 0;
  return Math.round((line.amount * off) / (line.unitAmount - off));
}

/**
 * What the discounts took off an invoice: what Stripe says (`total_discount_amounts`) plus what
 * it put inside the prorated lines of a change of plan. A prorated line that gives back unused
 * time subtracts (the credit was discounted too): an upgrade from Plus to Pro with 20 % off
 * says −1.00 (the difference at list price, 5.00, charged as 4.00). Null if nothing came off.
 */
export function paymentDiscountOf(input: {
  readonly currency: string;
  /** `total_discount_amounts`, by discount. */
  readonly totals: readonly { readonly discount: string; readonly amount: number }[];
  readonly lines: readonly DiscountedLine[];
  /** The invoice's discounts, by id, with their coupon (if expanded). */
  readonly coupons: ReadonlyMap<string, CouponTerms>;
  readonly codes: readonly string[];
}): PaymentDiscount | null {
  const stated = input.totals.reduce((sum, d) => sum + d.amount, 0);
  let prorated = 0;
  for (const line of input.lines) {
    if (!line.proration) continue;
    for (const entry of line.discountAmounts) {
      const coupon = input.coupons.get(entry.discount);
      if (entry.amount !== 0 || coupon === undefined) continue;
      prorated += proratedOff(line, coupon, input.currency);
    }
  }
  const amount = stated + prorated;
  return amount > 0 ? { amount, codes: input.codes, prorated: prorated !== 0 } : null;
}

/** The id of a discount as an invoice line or total names it. */
export function discountIdOf(discount: string | Stripe.Discount | Stripe.DeletedDiscount): string {
  return typeof discount === 'string' ? discount : discount.id;
}

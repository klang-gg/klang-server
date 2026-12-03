/**
 * Plans, prices and what the web sees of a subscription (docs/06-monetizacion.md).
 *
 * Stripe does the charging (since 0.0.29); here there's only the catalogue the
 * interface shows and the schemas that cross the API and the gateway.
 */
import { z } from 'zod';

import type { IndividualPlan } from './entitlements.js';
import { snowflakeSchema } from './user.js';

/** What can be bought: two individual plans and two server tiers. */
export const PRODUCTS = ['plus', 'pro', 'tier1', 'tier2'] as const;
export type Product = (typeof PRODUCTS)[number];

export const INTERVALS = ['month', 'year'] as const;
export type Interval = (typeof INTERVALS)[number];

/** Server ones are bought for a specific server. */
export function isServerProduct(product: Product): product is 'tier1' | 'tier2' {
  return product === 'tier1' || product === 'tier2';
}

export function tierOf(product: 'tier1' | 'tier2'): 1 | 2 {
  return product === 'tier1' ? 1 : 2;
}

/**
 * The reference currency: US dollars (decision of October 2026, docs/06). The panel's MRR and
 * the unit costs (`UNIT_COSTS`) are counted in it, and it's what's shown when nothing says
 * otherwise. Since 0.0.29 Klang sells in `CURRENCIES` (euros too). As an ISO 4217 code and in
 * upper case, as `Intl` wants it; Stripe writes it in lower case.
 */
export const CURRENCY = 'USD';

/** Whether a currency (any case) is the reference one, `CURRENCY`. */
export function isOurCurrency(currency: string | null | undefined): boolean {
  return currency?.toUpperCase() === CURRENCY;
}

/**
 * What Klang sells in since 0.0.29 (S2, docs/06, "Moneda"): euros and US dollars, with the same
 * number (4,99 € and $4.99, `PRICES`). Each Stripe price carries both. Upper case, like
 * `CURRENCY`; Stripe writes them in lower case.
 */
export const CURRENCIES = ['EUR', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** The `Currency` of a currency as Stripe writes it, or null if Klang doesn't sell in it. */
export function saleCurrencyOf(currency: string | null | undefined): Currency | null {
  const upper = currency?.toUpperCase();
  return CURRENCIES.find((c) => c === upper) ?? null;
}

/**
 * The countries that pay in euros (ISO 3166-1 alpha-2): the European Union, the rest of the
 * European Economic Area, Switzerland and the United Kingdom, and the European countries that
 * use the euro without being in the Union. Everywhere else, dollars (docs/06, "Moneda").
 */
// prettier-ignore
const EURO_COUNTRIES: ReadonlySet<string> = new Set([
  // The European Union.
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
  'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
  // The rest of the EEA, Switzerland and the United Kingdom.
  'IS', 'LI', 'NO', 'CH', 'GB',
  // The euro outside the Union.
  'AD', 'MC', 'SM', 'VA', 'ME', 'XK',
]);

/**
 * The currency for a country (a card's, an IP's), upper or lower case: euros in Europe, dollars
 * elsewhere and when the country isn't known.
 */
export function currencyForCountry(country: string | null | undefined): Currency {
  return country && EURO_COUNTRIES.has(country.toUpperCase()) ? 'EUR' : 'USD';
}

/**
 * Prices in cents, the same number in every currency of `CURRENCIES` (4,99 € and $4.99). The
 * yearly one is 10 months: two free (docs/06). The truth is the provider; this is what's shown,
 * and it's checked against the provider when creating the products.
 */
export const PRICES: Record<Product, Record<Interval, number>> = {
  plus: { month: 499, year: 4990 },
  pro: { month: 999, year: 9990 },
  tier1: { month: 499, year: 4990 },
  tier2: { month: 1199, year: 11990 },
};

const priceFormats = new Map<string, Intl.NumberFormat>();

/**
 * An amount in cents as `Intl` writes it in each language, without forcing it: `$4.99` in
 * English, `4,99 US$` in Spanish, `4,99 $US` in French. By default in `MONEDA` and in
 * Spanish (`es-ES`), which is how the staff panel sees it; the web and the panel pass another
 * currency when the price or the payment is in another one (euros, since 0.0.29). Always with two
 * decimals: `5 US$` reads as rounded.
 */
export function formatPrice(cents: number, locale = 'es-ES', currency: string = CURRENCY): string {
  const code = currency.toUpperCase();
  const key = `${locale}|${code}`;
  let format = priceFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    priceFormats.set(key, format);
  }
  return format.format(cents / 100);
}

/** Grace days of a failed payment before losing the perks (docs/06). */
export const GRACE_DAYS = 3;

export const subscriptionStatusSchema = z.enum(['active', 'past_due', 'canceled', 'expired']);
export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;

/**
 * POST /api/v1/billing/checkout. The payment's look is the web's alone (Stripe's Elements styled
 * with the theme in use, 0.0.29): the colours an older web sent (`appearance`) are dropped, as
 * any other unknown key.
 */
export const createCheckoutSchema = z
  .object({
    product: z.enum(PRODUCTS),
    interval: z.enum(INTERVALS),
    guildId: snowflakeSchema.optional(),
  })
  .refine((c) => !isServerProduct(c.product) || c.guildId !== undefined, {
    message: 'A server tier is bought for a server.',
    path: ['guildId'],
  });
export type CreateCheckout = z.infer<typeof createCheckoutSchema>;

/**
 * POST /api/v1/billing/checkout (0.0.29): a Stripe Checkout session (`ui_mode: elements`) that
 * the web paints in its own dialog (`@stripe/stripe-js`, `initCheckoutElementsSdk`). The plan
 * arrives through the gateway when Stripe's webhook does, never from here.
 */
export interface CheckoutStarted {
  /** For `initCheckoutElementsSdk`: only the browser that asked for it uses it. */
  readonly clientSecret: string;
  /** `cs_…`: the same `session_id` Stripe puts in the return URL. */
  readonly sessionId: string;
}

/** PUT /api/v1/billing/boost: the server a Pro applies their Tier 1 to, or none. */
export const applyIncludedTierSchema = z.object({ guildId: snowflakeSchema.nullable() });

/** A plan the staff has given you, without charge (docs/02, `plan_grants`). */
export const planGiftSchema = z.object({
  plan: z.enum(['plus', 'pro']),
  /** Until when; null = no end date. */
  until: z.string().nullable(),
});
export type PlanGift = z.infer<typeof planGiftSchema>;

/**
 * A plan change scheduled for the renewal (docs/06, changing plans): downgrading or
 * going from yearly to monthly. Until `desde` the current one stays; it can be undone.
 */
export const pendingChangeSchema = z.object({
  product: z.enum(PRODUCTS),
  interval: z.enum(INTERVALS),
  /** When it applies: the renewal. */
  since: z.string(),
});
export type PendingChange = z.infer<typeof pendingChangeSchema>;

/**
 * Your individual plan, as the web sees it (READY and SUBSCRIPTION_UPDATE). `plan` is the one
 * that counts (the best between what you pay and what the staff has given you); the other
 * fields describe your paid subscription, if you have one, and `regalo` the gifted plan in force.
 */
export const mySubscriptionSchema = z.object({
  /** The plan that counts right now: `free` if neither what's paid nor a gift give perks. */
  plan: z.enum(['free', 'plus', 'pro']),
  /**
   * The purchased plan, even if it no longer gives perks (for "your Plus expired"). `null`:
   * you haven't bought anything and the plan is only the gift; the billing fields mean
   * nothing (`status` comes as `expired`).
   */
  purchased: z.enum(['plus', 'pro']).nullable(),
  status: subscriptionStatusSchema,
  recurringInterval: z.enum(INTERVALS),
  currentPeriodEnd: z.string().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** If it's unpaid, until when the grace lasts. */
  pastDueUntil: z.string().nullable(),
  /** The server that gets the Tier 1 included in Pro. */
  boostedGuildId: snowflakeSchema.nullable(),
  /** The plan the staff has given you that's still in force (the best, if there were more). */
  gift: planGiftSchema.nullable(),
  /**
   * The number of your live Overture Pass, which gives you Pro as long as Klang exists
   * (docs/06), or null. Optional when reading: an older API doesn't send it.
   */
  overture: z.int().nullable().default(null),
  /** What changes on renewal, if something is scheduled. Optional when reading, like `overture`. */
  pendingChange: pendingChangeSchema.nullable().default(null),
});
export type MySubscription = z.infer<typeof mySubscriptionSchema>;

/**
 * Whether what you pay (Stripe) still gives perks, apart from a gift: to offer "Manage",
 * Pro's included Tier 1 or buying. Same rules as `hasBenefits` in `@klang/db`, with what
 * the web has.
 */
export function hasActivePayment(s: MySubscription | null | undefined, now = Date.now()): boolean {
  if (!s?.purchased) return false;
  const isFuture = (iso: string | null): boolean => iso !== null && Date.parse(iso) > now;
  switch (s.status) {
    case 'active':
      return true;
    case 'canceled':
      return isFuture(s.currentPeriodEnd);
    case 'past_due':
      return isFuture(s.pastDueUntil);
    case 'expired':
      return false;
  }
}

/** A server subscription you pay for (Settings › Subscription). */
export const serverSubscriptionSchema = z.object({
  guildId: snowflakeSchema,
  guildName: z.string().nullable(),
  tier: z.union([z.literal(1), z.literal(2)]),
  status: subscriptionStatusSchema,
  recurringInterval: z.enum(INTERVALS),
  currentPeriodEnd: z.string().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  pastDueUntil: z.string().nullable(),
  pendingChange: pendingChangeSchema.nullable().default(null),
  /**
   * The tier the server would have without this subscription (an Overture Pass, a Pro's Tier
   * 1, a staff gift or someone else paying): to warn that paying for the same adds nothing.
   */
  tierFromElsewhere: z.union([z.literal(0), z.literal(1), z.literal(2)]).default(0),
});
export type ServerSubscription = z.infer<typeof serverSubscriptionSchema>;

/** GET /api/v1/billing */
export const billingSchema = z.object({
  subscription: mySubscriptionSchema.nullable(),
  servers: z.array(serverSubscriptionSchema),
  /** Whether billing is configured in this environment (without Stripe, the web doesn't offer buying). */
  available: z.boolean(),
  /**
   * The currency prices are shown and charged in (0.0.29, S2): the one you already pay Stripe in
   * (a customer has a single one), otherwise your country's, if the API knows it (Cloudflare's);
   * null if neither (the web then shows the reference one, `CURRENCY`). Optional when reading:
   * an older API doesn't send it.
   */
  currency: z.enum(CURRENCIES).nullable().default(null),
});
export type Billing = z.infer<typeof billingSchema>;

/** What your plan is without needing a subscription (for painting). */
export function planOfMySubscription(s: MySubscription | null | undefined): IndividualPlan {
  return s?.plan ?? 'free';
}

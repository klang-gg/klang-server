/**
 * Billing in the admin panel (admins only): subscriptions, Stripe payments and the plans the
 * staff gifts (docs/02, `plan_grants`). Shared by the API and the panel.
 *
 * The panel acts on Stripe (cancel, revoke, refund) and what changes is applied the way the
 * webhooks apply it (docs/06). What was charged through Polar, before 0.0.29, is history: it's
 * shown, never acted on.
 */
import { z } from 'zod';

import type { AdminPerson } from './platform-moderation.js';
import {
  PRODUCTS,
  subscriptionStatusSchema,
  type PendingChange,
  type Interval,
  type Product,
} from './subscriptions.js';
import { snowflakeSchema } from './user.js';

/**
 * The Stripe API version Klang speaks (0.0.29, docs/06): the one the API's `stripe` SDK is typed
 * for. The client pins it (apps/api/src/stripe.ts) and the webhook endpoint is created with it,
 * so a change in the account's default never changes the shape of what arrives. Upgrading the
 * SDK means changing it here, on purpose (the typecheck fails until then).
 */
export const STRIPE_API_VERSION = '2026-11-18.endive';

// --- Subscriptions ---

export const SUBSCRIPTION_KINDS = ['individual', 'server'] as const;
export type SubscriptionKind = (typeof SUBSCRIPTION_KINDS)[number];

/** GET /api/admin/v1/subscriptions: the filters, all optional. */
export const subscriptionListQuerySchema = z.object({
  type: z.enum(SUBSCRIPTION_KINDS).optional(),
  product: z.enum(PRODUCTS).optional(),
  status: subscriptionStatusSchema.optional(),
  /**
   * Person (name, username, email or id), server (name or id), or the provider's id of the
   * subscription (Stripe's `sub_…`, Polar's) or of the customer (`cus_…`).
   */
  q: z.string().trim().max(100).optional(),
  before: snowflakeSchema.optional(),
});
export type SubscriptionListQuery = z.infer<typeof subscriptionListQuerySchema>;

export interface AdminServerSummary {
  readonly id: string;
  readonly name: string;
}

/** A subscription (from either table), as the panel lists it. */
export interface AdminSubscriptionRow {
  /** Our id (snowflake), not the provider's. */
  readonly id: string;
  readonly type: SubscriptionKind;
  /** Who charged it: Stripe, or Polar before 0.0.29 (history, read only). */
  readonly provider: BillingProvider;
  readonly product: Product;
  readonly status: z.infer<typeof subscriptionStatusSchema>;
  /** Who pays. */
  readonly user: AdminPerson | null;
  /** In server ones, which server. */
  readonly server: AdminServerSummary | null;
  /** In cents of `moneda`, per period. */
  readonly amount: number;
  readonly currency: string;
  readonly interval: Interval;
  readonly currentPeriodEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly pastDueUntil: string | null;
  readonly refundedAt: string | null;
  /** What changes at renewal, if the person has scheduled it (docs/06, changing plans). */
  readonly pendingChange: PendingChange | null;
  /** Whether it grants benefits right now (docs/02, "has perks"). */
  readonly hasBenefits: boolean;
  readonly createdAt: string;
}

/** The payment providers Klang has used: Stripe, and Polar before 0.0.29 (history). */
export type BillingProvider = 'polar' | 'stripe';

/** A provider's webhook that touched a subscription, summarised for the history. */
export interface AdminWebhook {
  readonly eventId: string;
  readonly provider: BillingProvider;
  readonly type: string;
  readonly receivedAt: string;
  readonly processedAt: string | null;
  readonly error: string | null;
  /** What it said: the provider's status and what changes from one event to another. */
  readonly status: string | null;
  readonly cancelAtPeriodEnd: boolean | null;
  readonly currentPeriodEnd: string | null;
  /** In payment ones (Polar's orders, Stripe's invoices): the total and what was refunded. */
  readonly amount: number | null;
  readonly refunded: number | null;
  readonly currency: string | null;
}

export interface AdminSubscription extends AdminSubscriptionRow {
  readonly providerSubscriptionId: string;
  readonly providerCustomerId: string | null;
  readonly pastDueSince: string | null;
  readonly updatedAt: string;
  /** Pro: the server its included Tier 1 applies to. */
  readonly boostedServer: AdminServerSummary | null;
  /** The webhooks that touched it, newest first (the last 100). */
  readonly history: readonly AdminWebhook[];
}

/** Cancel at period end or revoke now: always with a reason (it stays in the log). */
export const subscriptionActionSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

// --- Payments (Stripe's charges and invoices) ---

/** The refund reasons Stripe accepts (`refunds.create`, `reason`), the ones the staff picks. */
export const REFUND_REASONS = ['requested_by_customer', 'duplicate', 'fraudulent'] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

/**
 * The ones Polar accepted, before 0.0.29: they're still read in Polar's refunds and in the staff
 * log of that time (docs/06, the history), never offered.
 */
export const POLAR_REFUND_REASONS = [
  'customer_request',
  'service_disruption',
  'satisfaction_guarantee',
  'duplicate',
  'fraudulent',
  'other',
] as const;

/** Every reason the panel can find stored and names in words: Stripe's and Polar's. */
export const KNOWN_REFUND_REASONS = [
  ...new Set([...REFUND_REASONS, ...POLAR_REFUND_REASONS]),
] as readonly (RefundReason | (typeof POLAR_REFUND_REASONS)[number])[];

export const refundSchema = z.object({
  /** In cents of the payment's currency, tax included; at most what's left to refund. */
  amount: z.int().min(1).max(10_000_000),
  reason: z.enum(REFUND_REASONS),
  /** Why, in words: it goes to the staff log and in the refund's metadata in Stripe. */
  comment: z.string().trim().min(3).max(500),
});
export type Refund = z.infer<typeof refundSchema>;

export interface AdminRefund {
  readonly id: string;
  readonly createdAt: string;
  readonly amount: number;
  readonly currency: string;
  /** Stripe's reason (`REFUND_REASONS`), or empty if it has none. */
  readonly reason: string;
  /** `pending`, `succeeded`, `failed`, `canceled` or `requires_action`. */
  readonly status: string;
}

/** The invoice a payment paid, in Stripe: what the person receives and sees in the portal. */
export interface AdminInvoice {
  readonly id: string;
  /** Its number (`XPE612BW-0003`); null while it's a draft. */
  readonly number: string | null;
  /** Stripe's page of the invoice, the one the person gets by email. */
  readonly url: string | null;
}

/**
 * A payment (a Stripe charge): the first one, each renewal, an upgrade, the pass. Most pay an
 * invoice; one that doesn't has `invoice` null.
 */
export interface AdminPayment {
  /** Stripe's charge, `ch_…` (or `py_…`): what's refunded. */
  readonly id: string;
  readonly createdAt: string;
  /** `paid`, `refunded`, `partially_refunded`, `disputed`, `pending` or `failed`. */
  readonly status: string;
  readonly description: string;
  /** Tax included, in cents of `currency`. */
  readonly total: number;
  /** The tax of its invoice (0 where Klang isn't registered for it); null without an invoice. */
  readonly tax: number | null;
  readonly refunded: number;
  /** What can still be refunded, tax included (0 if it failed or is disputed). */
  readonly refundable: number;
  readonly currency: string;
  readonly invoice: AdminInvoice | null;
  /**
   * What a discount code took off it (0.0.30), tax included, with the codes typed (empty if the
   * team applied a coupon without a code); null without a discount. Optional: an API from before
   * 0.0.30 doesn't send it. `prorated` (0.0.31): part of it was inside the prorated lines of a
   * change of plan, where Stripe doesn't state it, and it's worked out from them (to a cent).
   */
  readonly discount?: {
    readonly amount: number;
    readonly codes: readonly string[];
    readonly prorated?: boolean;
  } | null;
  readonly providerSubscriptionId: string | null;
  /** Our subscription, if it's one we know (to link to it). */
  readonly subscriptionId: string | null;
  readonly refunds: readonly AdminRefund[];
}

/** Payments of a person or a subscription, newest first. `next` is Stripe's cursor. */
export interface AdminPaymentsPage {
  readonly items: readonly AdminPayment[];
  readonly next: string | null;
}

/** GET …/payments: where the next page starts, Stripe's id of the last one seen. */
export const paymentsQuerySchema = z.object({
  after: z
    .string()
    .regex(/^(ch|py|in)_[A-Za-z0-9]{1,64}$/)
    .optional(),
});

// --- Plans gifted by the staff ---

export const createGrantSchema = z
  .object({
    userId: snowflakeSchema.optional(),
    guildId: snowflakeSchema.optional(),
    plan: z.enum(['plus', 'pro']).optional(),
    tier: z.union([z.literal(1), z.literal(2)]).optional(),
    /** Until when (ISO); null = no end. */
    until: z.iso.datetime({ offset: true }).nullable(),
    reason: z.string().trim().min(3).max(500),
  })
  .refine(
    (c) =>
      (c.userId !== undefined &&
        c.plan !== undefined &&
        c.guildId === undefined &&
        c.tier === undefined) ||
      (c.guildId !== undefined &&
        c.tier !== undefined &&
        c.userId === undefined &&
        c.plan === undefined),
    { message: 'A plan is for a person and a tier is for a server.' },
  );
export type CreateGrant = z.infer<typeof createGrantSchema>;

export const removeGrantSchema = z.object({ reason: z.string().trim().min(3).max(500) });

/** GET /api/admin/v1/grants */
export const grantListQuerySchema = z.object({
  /** Only the ones still in effect. */
  active: z.enum(['1', '0']).optional(),
  before: snowflakeSchema.optional(),
});

export interface AdminGrant {
  readonly id: string;
  readonly user: AdminPerson | null;
  readonly server: AdminServerSummary | null;
  readonly plan: 'plus' | 'pro' | null;
  readonly tier: 1 | 2 | null;
  readonly reason: string;
  readonly until: string | null;
  readonly createdAt: string;
  readonly createdBy: AdminPerson | null;
  readonly endedAt: string | null;
  /** Who removed it; null if it expired on its own (or the account was deleted). */
  readonly removedBy: AdminPerson | null;
  readonly inForce: boolean;
}

/** What the panel shows about billing on a person's detail page. */
export interface AdminUserBilling {
  /** The plan in effect now (the paid or the gifted one, whichever is better). */
  readonly plan: 'free' | 'plus' | 'pro';
  /** Theirs: individual ones and those of servers they pay for. */
  readonly subscriptions: readonly AdminSubscriptionRow[];
  readonly grants: readonly AdminGrant[];
}

/** What the panel shows about billing on a server's detail page. */
export interface AdminServerBilling {
  /** The tier in effect now and until when (null = no date). */
  readonly tier: number;
  readonly tierExpiresAt: string | null;
  readonly subscriptions: readonly AdminSubscriptionRow[];
  /** Who applies the Tier 1 included in their Pro to it. */
  readonly boostedBy: readonly AdminPerson[];
  readonly grants: readonly AdminGrant[];
}

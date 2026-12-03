/**
 * Stripe webhooks for the tests (Klang 0.0.29, docs/06): signed the way Stripe signs them, and
 * minimal Stripe objects to put in them. **The** helper of the API tests and the e2e
 * (`@klang/shared/stripe-testing`); the Polar ones were copied into eleven files.
 *
 * Only for tests: it's a subpath of its own, out of the package's index, so neither the web nor
 * the API bundle it. The API verifies with the official SDK (`stripe.webhooks`), and
 * apps/api/src/stripe.test.ts checks that what this signs, the SDK accepts.
 *
 * The objects carry the fields Klang reads, in the shape of `STRIPE_API_VERSION` (the period of
 * a subscription is in its items; an invoice's subscription, in `parent.subscription_details`).
 * Anything else goes in `extra`.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { STRIPE_API_VERSION } from './billing.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** An id with Stripe's look: `sub_…`, `cus_…`, `evt_…`, `cs_test_…`. */
export function stripeId(prefix: string): string {
  const bytes = randomBytes(24);
  let id = '';
  for (const byte of bytes) id += ALPHABET.charAt(byte % ALPHABET.length);
  return `${prefix}_${id}`;
}

/** Seconds since the epoch, as Stripe writes times. */
export function stripeTime(date: Date | number = Date.now()): number {
  return Math.floor((typeof date === 'number' ? date : date.getTime()) / 1000);
}

/**
 * The secret the API checks: `STRIPE_WEBHOOK_SECRET` from the environment (the API tests load
 * the root `.env`), or from the root `.env` (the e2e don't), or `dev`, the API's default.
 */
export function stripeWebhookSecret(): string {
  const fromEnv = process.env['STRIPE_WEBHOOK_SECRET']?.trim();
  if (fromEnv) return fromEnv;
  const file = new URL('../../../.env', import.meta.url);
  if (existsSync(file)) {
    const line = /^STRIPE_WEBHOOK_SECRET=(.*)$/m.exec(readFileSync(file, 'utf8'))?.[1]?.trim();
    if (line) return line;
  }
  return 'dev';
}

/**
 * The `Stripe-Signature` header of a body: `t=<seconds>,v1=<hex HMAC-SHA256 of "t.body">`, with
 * the endpoint's secret as the key, as it is (`whsec_…` included).
 */
export function stripeSignature(
  payload: string,
  secret: string = stripeWebhookSecret(),
  timestamp: number = stripeTime(),
): string {
  const signature = createHmac('sha256', secret)
    .update(`${String(timestamp)}.${payload}`, 'utf8')
    .digest('hex');
  return `t=${String(timestamp)},v1=${signature}`;
}

export interface StripeTestEvent<T extends object = Record<string, unknown>> {
  readonly id: string;
  readonly object: 'event';
  readonly api_version: string;
  readonly created: number;
  readonly livemode: false;
  readonly pending_webhooks: number;
  readonly request: { readonly id: string | null; readonly idempotency_key: string | null };
  readonly type: string;
  readonly data: { readonly object: T; readonly previous_attributes?: Record<string, unknown> };
}

/** An event as Stripe sends it: `type` and its object in `data.object`. */
export function stripeEvent<T extends object>(
  type: string,
  object: T,
  options: {
    readonly id?: string;
    readonly created?: number;
    readonly previousAttributes?: Record<string, unknown>;
  } = {},
): StripeTestEvent<T> {
  return {
    id: options.id ?? stripeId('evt'),
    object: 'event',
    api_version: STRIPE_API_VERSION,
    created: options.created ?? stripeTime(),
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: {
      object,
      ...(options.previousAttributes ? { previous_attributes: options.previousAttributes } : {}),
    },
  };
}

/**
 * POSTs an event (or a raw body) to the API's `/webhooks/stripe`, signed. `secret` and
 * `timestamp` change the signature (a wrong one, an old one); `signature` replaces the header.
 */
export async function sendStripeWebhook(
  api: string,
  event: object | string,
  options: {
    readonly secret?: string;
    readonly timestamp?: number;
    readonly signature?: string;
  } = {},
): Promise<Response> {
  const body = typeof event === 'string' ? event : JSON.stringify(event);
  return fetch(`${api.replace(/\/$/, '')}/webhooks/stripe`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'stripe-signature':
        options.signature ??
        stripeSignature(body, options.secret ?? stripeWebhookSecret(), options.timestamp),
    },
    body,
  });
}

type Extra = Record<string, unknown>;

/** A price of our catalogue: its `lookup_key` (`plus_month`, `overture`…) says what it is. */
export function stripePrice(input: {
  readonly lookupKey: string;
  readonly unitAmount: number;
  readonly currency?: string;
  readonly interval?: 'month' | 'year' | null;
  readonly id?: string;
  readonly extra?: Extra;
}): Extra {
  return {
    id: input.id ?? stripeId('price'),
    object: 'price',
    active: true,
    currency: input.currency ?? 'usd',
    lookup_key: input.lookupKey,
    metadata: {},
    product: stripeId('prod'),
    recurring:
      input.interval === null
        ? null
        : { interval: input.interval ?? 'month', interval_count: 1, usage_type: 'licensed' },
    tax_behavior: 'inclusive',
    type: input.interval === null ? 'one_time' : 'recurring',
    unit_amount: input.unitAmount,
    ...input.extra,
  };
}

/** A subscription with one item (one price), as `customer.subscription.*` carries it. */
export function stripeSubscription(input: {
  readonly customer: string;
  readonly price: Extra;
  readonly status?: string;
  readonly id?: string;
  readonly metadata?: Record<string, string>;
  readonly cancelAtPeriodEnd?: boolean;
  readonly cancelAt?: number | null;
  readonly currentPeriodStart?: number;
  readonly currentPeriodEnd?: number;
  readonly extra?: Extra;
}): Extra {
  const start = input.currentPeriodStart ?? stripeTime();
  const month = 30 * 24 * 60 * 60;
  const end = input.currentPeriodEnd ?? start + month;
  const id = input.id ?? stripeId('sub');
  return {
    id,
    object: 'subscription',
    cancel_at: input.cancelAt ?? null,
    cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
    canceled_at: null,
    created: start,
    currency: input.price['currency'] ?? 'usd',
    customer: input.customer,
    ended_at: null,
    items: {
      object: 'list',
      data: [
        {
          id: stripeId('si'),
          object: 'subscription_item',
          current_period_start: start,
          current_period_end: end,
          price: input.price,
          quantity: 1,
          subscription: id,
        },
      ],
      has_more: false,
    },
    latest_invoice: null,
    livemode: false,
    metadata: input.metadata ?? {},
    schedule: null,
    start_date: start,
    status: input.status ?? 'active',
    ...input.extra,
  };
}

/** A Checkout session: `subscription` mode for plans and tiers, `payment` for the pass. */
export function stripeCheckoutSession(input: {
  readonly customer: string;
  readonly mode: 'subscription' | 'payment';
  readonly id?: string;
  readonly subscription?: string | null;
  readonly paymentIntent?: string | null;
  readonly amountTotal?: number;
  readonly currency?: string;
  readonly status?: 'open' | 'complete' | 'expired';
  readonly paymentStatus?: 'paid' | 'unpaid' | 'no_payment_required';
  readonly metadata?: Record<string, string>;
  readonly extra?: Extra;
}): Extra {
  return {
    id: input.id ?? stripeId('cs_test'),
    object: 'checkout.session',
    amount_total: input.amountTotal ?? 0,
    currency: input.currency ?? 'usd',
    customer: input.customer,
    livemode: false,
    metadata: input.metadata ?? {},
    mode: input.mode,
    payment_intent: input.paymentIntent ?? (input.mode === 'payment' ? stripeId('pi') : null),
    payment_status: input.paymentStatus ?? 'paid',
    status: input.status ?? 'complete',
    subscription:
      input.subscription === undefined
        ? input.mode === 'subscription'
          ? stripeId('sub')
          : null
        : input.subscription,
    ...input.extra,
  };
}

/** An invoice, of a subscription if `subscription` is given (`invoice.paid`, `…payment_failed`). */
export function stripeInvoice(input: {
  readonly customer: string;
  readonly subscription?: string | null;
  readonly id?: string;
  readonly status?: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void';
  readonly amountPaid?: number;
  readonly total?: number;
  readonly currency?: string;
  readonly billingReason?: string;
  /** The subscription's metadata, which Stripe copies into its invoices (its origin, 0.0.30). */
  readonly subscriptionMetadata?: Record<string, string>;
  readonly extra?: Extra;
}): Extra {
  const subscription = input.subscription ?? null;
  return {
    id: input.id ?? stripeId('in'),
    object: 'invoice',
    amount_paid: input.amountPaid ?? input.total ?? 0,
    billing_reason: input.billingReason ?? 'subscription_cycle',
    currency: input.currency ?? 'usd',
    customer: input.customer,
    livemode: false,
    parent:
      subscription === null
        ? null
        : {
            type: 'subscription_details',
            quote_details: null,
            subscription_details: { metadata: input.subscriptionMetadata ?? {}, subscription },
          },
    status: input.status ?? 'paid',
    total: input.total ?? 0,
    ...input.extra,
  };
}

/** A charge (`charge.refunded`, `charge.dispute.created` carries a dispute with its `charge`). */
export function stripeCharge(input: {
  readonly customer: string;
  readonly amount: number;
  readonly id?: string;
  readonly amountRefunded?: number;
  readonly currency?: string;
  readonly paymentIntent?: string | null;
  readonly metadata?: Record<string, string>;
  readonly extra?: Extra;
}): Extra {
  const refunded = input.amountRefunded ?? 0;
  return {
    id: input.id ?? stripeId('ch'),
    object: 'charge',
    amount: input.amount,
    amount_refunded: refunded,
    currency: input.currency ?? 'usd',
    customer: input.customer,
    livemode: false,
    metadata: input.metadata ?? {},
    paid: true,
    payment_intent: input.paymentIntent ?? stripeId('pi'),
    refunded: refunded >= input.amount,
    status: 'succeeded',
    ...input.extra,
  };
}

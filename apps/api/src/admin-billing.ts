/**
 * Billing in the admin panel (admins only): subscriptions, payments and the plans the staff
 * gifts (docs/02, `plan_grants`; docs/06).
 *
 * What's done on Stripe (cancelling, revoking, refunding) doesn't write our copy by hand: right
 * after, the subscription is read again from Stripe and applied with the webhook's own code
 * (`syncStripeSubscription`), and the webhook that follows changes nothing more. That way
 * there's a single path writing `subscriptions`. What was charged through Polar, before 0.0.29,
 * is history: it's shown and never acted on (Polar isn't called any more). Gifts, on the other
 * hand, are ours: they're written here and announced right away through the gateway.
 */
import {
  and,
  pendingChangeOf,
  isGrantActive,
  desc,
  eq,
  graceEnd,
  gt,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  planOf,
  schema,
  sql,
  hasBenefits,
} from '@klang/db';
import {
  ErrorCode,
  generate,
  tierOf,
  effectiveTier,
  type AdminUserBilling,
  type AdminServerBilling,
  type AdminGrant,
  type AdminPage,
  type AdminPaymentsPage,
  type AdminPayment,
  type AdminServerSummary,
  type AdminSubscription,
  type AdminSubscriptionRow,
  type AdminWebhook,
  type CreateGrant,
  type SubscriptionListQuery,
  type BillingProvider,
  type Refund,
} from '@klang/shared';
import { z } from 'zod';

import { announceSubscription, recomputeTier } from './billing.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { refundPayment, refundableOf } from './refunds.js';
import { internalId, optionalInternalId, searchedId } from './staff-ids.js';
import { adminUsers, recordStaffAction } from './staff.js';
import { stripeApi, type StripeChargeInfo, type StripeInvoiceInfo } from './stripe-api.js';
import { cancelAtPeriodEnd, readManaged, stripeManagement } from './stripe-manage.js';
import { syncStripeSubscription } from './stripe-webhooks.js';
import { billingAvailable } from './stripe.js';

export const BILLING_PAGE_SIZE = 50;
/** A gift lasts this at most (or has no end). */
const MAX_GIFT_MS = 10 * 365 * 24 * 60 * 60 * 1000;

type IndividualRow = typeof schema.subscriptions.$inferSelect;
type GuildSubRow = typeof schema.guildSubscriptions.$inferSelect;
type GrantRow = typeof schema.planGrants.$inferSelect;

// --- The common bits ---

async function briefGuilds(
  ids: readonly (bigint | null)[],
): Promise<Map<string, AdminServerSummary>> {
  const unique = [...new Set(ids.filter((id): id is bigint => id !== null))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.guilds.id, name: schema.guilds.name })
    .from(schema.guilds)
    .where(inArray(schema.guilds.id, unique))
    .limit(unique.length);
  return new Map(rows.map((f) => [f.id.toString(), { id: f.id.toString(), name: f.name ?? '' }]));
}

function byIdDesc(a: { id: bigint }, b: { id: bigint }): number {
  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

type ListedSubscription =
  | { readonly type: 'individual'; readonly row: IndividualRow }
  | { readonly type: 'server'; readonly row: GuildSubRow };

async function toAdminRows(
  rows: readonly ListedSubscription[],
  now = Date.now(),
): Promise<AdminSubscriptionRow[]> {
  const [users, guilds] = await Promise.all([
    adminUsers(rows.map((f) => (f.type === 'individual' ? f.row.userId : f.row.subscriberUserId))),
    briefGuilds(rows.map((f) => (f.type === 'server' ? f.row.guildId : null))),
  ]);
  return rows.map(({ type: kind, row: sub }) => {
    const payer = kind === 'individual' ? sub.userId : sub.subscriberUserId;
    return {
      id: sub.id.toString(),
      type: kind,
      provider: sub.provider,
      product: kind === 'individual' ? sub.plan : sub.tier === 2 ? 'tier2' : 'tier1',
      status: sub.refundedAt === null ? sub.status : 'expired',
      user: users.get(payer.toString()) ?? null,
      server: kind === 'server' ? (guilds.get(sub.guildId.toString()) ?? null) : null,
      amount: sub.amount,
      currency: sub.currency,
      interval: sub.recurringInterval,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      pastDueUntil: graceEnd(sub)?.toISOString() ?? null,
      refundedAt: sub.refundedAt?.toISOString() ?? null,
      pendingChange: pendingChangeOf(sub),
      hasBenefits: hasBenefits(sub, now),
      createdAt: sub.createdAt.toISOString(),
    } satisfies AdminSubscriptionRow;
  });
}

/** Both tables, together and from newest to oldest. */
function merge(individuals: IndividualRow[], ofServers: GuildSubRow[]): ListedSubscription[] {
  return [
    ...individuals.map((row) => ({ type: 'individual' as const, row })),
    ...ofServers.map((row) => ({ type: 'server' as const, row })),
  ].sort((a, b) => byIdDesc(a.row, b.row));
}

// --- Subscriptions ---

/**
 * The panel's list, by cursor over both tables at once: `PAGINA` of each are requested
 * below the cursor, merged and cut. Since ids are snowflakes, the order is the same in both
 * and the next page starts where this one ends.
 */
export async function listSubscriptions(
  filters: SubscriptionListQuery,
): Promise<AdminPage<AdminSubscriptionRow>> {
  const kind =
    filters.product === undefined
      ? filters.type
      : filters.product === 'plus' || filters.product === 'pro'
        ? 'individual'
        : 'server';
  // Asking for "Plus" among the server ones (or the other way round) can't return anything.
  if (filters.type !== undefined && kind !== filters.type) return { items: [], next: null };

  // The search: matching users and servers, the provider's id of the subscription as is, or a
  // Stripe customer's (`cus_…`, by `billing_customers`).
  let users: bigint[] = [];
  let matchedGuilds: bigint[] = [];
  const q = filters.q;
  if (q) {
    const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    // A number finds by either id, the internal one or the compatible one (0.0.32, staff-ids.ts).
    const wantedId = searchedId(q);
    const isCustomer = /^cus_[A-Za-z0-9]{1,64}$/.test(q);
    let customers: bigint[];
    [users, matchedGuilds, customers] = await Promise.all([
      db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          or(
            ilike(schema.users.username, pattern),
            ilike(schema.users.displayName, pattern),
            ilike(schema.users.email, pattern),
            wantedId === null ? undefined : eq(schema.users.id, wantedId),
          ),
        )
        .limit(200)
        .then((rows) => rows.map((f) => f.id)),
      db
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(
          and(
            eq(schema.guilds.type, 'server'),
            or(
              ilike(schema.guilds.name, pattern),
              wantedId === null ? undefined : eq(schema.guilds.id, wantedId),
            ),
          ),
        )
        .limit(200)
        .then((rows) => rows.map((f) => f.id)),
      isCustomer
        ? db
            .select({ id: schema.billingCustomers.userId })
            .from(schema.billingCustomers)
            .where(eq(schema.billingCustomers.stripeCustomerId, q))
            .limit(1)
            .then((rows) => rows.map((f) => f.id))
        : Promise.resolve([]),
    ]);
    users = [...users, ...customers];
  }
  const before = optionalInternalId(filters.before);

  const s = schema.subscriptions;
  const g = schema.guildSubscriptions;
  const [individualSubs, guildSubs] = await Promise.all([
    kind === 'server'
      ? []
      : db
          .select()
          .from(s)
          .where(
            and(
              filters.product === 'plus' || filters.product === 'pro'
                ? eq(s.plan, filters.product)
                : undefined,
              filters.status === undefined ? undefined : eq(s.status, filters.status),
              before === undefined ? undefined : lt(s.id, before),
              q
                ? or(
                    eq(s.providerSubscriptionId, q),
                    users.length > 0 ? inArray(s.userId, users) : undefined,
                  )
                : undefined,
            ),
          )
          .orderBy(desc(s.id))
          .limit(BILLING_PAGE_SIZE),
    kind === 'individual'
      ? []
      : db
          .select()
          .from(g)
          .where(
            and(
              filters.product === 'tier1' || filters.product === 'tier2'
                ? eq(g.tier, tierOf(filters.product))
                : undefined,
              filters.status === undefined ? undefined : eq(g.status, filters.status),
              before === undefined ? undefined : lt(g.id, before),
              q
                ? or(
                    eq(g.providerSubscriptionId, q),
                    users.length > 0 ? inArray(g.subscriberUserId, users) : undefined,
                    matchedGuilds.length > 0 ? inArray(g.guildId, matchedGuilds) : undefined,
                  )
                : undefined,
            ),
          )
          .orderBy(desc(g.id))
          .limit(BILLING_PAGE_SIZE),
  ]);

  const page = merge(individualSubs, guildSubs).slice(0, BILLING_PAGE_SIZE);
  const items = await toAdminRows(page);
  return { items, next: items.length === BILLING_PAGE_SIZE ? (items.at(-1)?.id ?? null) : null };
}

/** A subscription by our id, whether individual or a server's. */
async function subscriptionById(id: bigint): Promise<ListedSubscription> {
  const [individual] = await db
    .select()
    .from(schema.subscriptions)
    .where(eq(schema.subscriptions.id, id))
    .limit(1);
  if (individual) return { type: 'individual', row: individual };
  const [guildSubs] = await db
    .select()
    .from(schema.guildSubscriptions)
    .where(eq(schema.guildSubscriptions.id, id))
    .limit(1);
  if (guildSubs) return { type: 'server', row: guildSubs };
  throw new ApiError(ErrorCode.UNKNOWN_SUBSCRIPTION, 404);
}

/** What matters from a stored Polar webhook (history), without trusting its shape. */
const polarSummarySchema = z.object({
  data: z
    .object({
      status: z.string().nullish().catch(null),
      cancel_at_period_end: z.boolean().nullish().catch(null),
      current_period_end: z.string().nullish().catch(null),
      total_amount: z.number().nullish().catch(null),
      refunded_amount: z.number().nullish().catch(null),
      currency: z.string().nullish().catch(null),
    })
    .catch({}),
});

/**
 * The same from a Stripe event (`data.object`): a subscription (its status, whether it renews,
 * the end of its period, in its item), an invoice (its status, total and what credit notes took
 * off it) or a Checkout session (its status and total).
 */
const stripeSummarySchema = z.object({
  data: z
    .object({
      object: z
        .object({
          status: z.string().nullish().catch(null),
          cancel_at_period_end: z.boolean().nullish().catch(null),
          items: z
            .object({ data: z.array(z.object({ current_period_end: z.number() })) })
            .nullish()
            .catch(null),
          total: z.number().nullish().catch(null),
          amount_total: z.number().nullish().catch(null),
          post_payment_credit_notes_amount: z.number().nullish().catch(null),
          currency: z.string().nullish().catch(null),
        })
        .catch({}),
    })
    .catch({ object: {} }),
});

type WebhookSaid = Pick<
  AdminWebhook,
  'status' | 'cancelAtPeriodEnd' | 'currentPeriodEnd' | 'amount' | 'refunded' | 'currency'
>;

function polarSaid(payload: unknown): WebhookSaid {
  const parsed = polarSummarySchema.safeParse(payload);
  const data = parsed.success ? parsed.data.data : {};
  return {
    status: data.status ?? null,
    cancelAtPeriodEnd: data.cancel_at_period_end ?? null,
    currentPeriodEnd: data.current_period_end ?? null,
    amount: data.total_amount ?? null,
    refunded: data.refunded_amount ?? null,
    currency: data.currency ?? null,
  };
}

function stripeSaid(payload: unknown): WebhookSaid {
  const parsed = stripeSummarySchema.safeParse(payload);
  const o = parsed.success ? parsed.data.data.object : {};
  const periodEnd = o.items?.data[0]?.current_period_end;
  return {
    status: o.status ?? null,
    cancelAtPeriodEnd: o.cancel_at_period_end ?? null,
    currentPeriodEnd: periodEnd === undefined ? null : new Date(periodEnd * 1000).toISOString(),
    amount: o.total ?? o.amount_total ?? null,
    // 0 is "nothing refunded": not worth saying.
    refunded:
      (o.post_payment_credit_notes_amount ?? 0) > 0
        ? (o.post_payment_credit_notes_amount ?? null)
        : null,
    currency: o.currency ?? null,
  };
}

/** A stored webhook, summarised: Stripe's, or Polar's from before 0.0.29 (history). */
export function webhookSummary(sub: typeof schema.processedWebhooks.$inferSelect): AdminWebhook {
  const provider: BillingProvider = sub.provider;
  return {
    eventId: sub.eventId,
    provider,
    type: sub.type,
    receivedAt: sub.receivedAt.toISOString(),
    processedAt: sub.processedAt?.toISOString() ?? null,
    error: sub.error,
    ...(provider === 'stripe' ? stripeSaid(sub.payload) : polarSaid(sub.payload)),
  };
}

export async function subscriptionDetails(id: bigint): Promise<AdminSubscription> {
  const found = await subscriptionById(id);
  const { row: sub } = found;
  const boosted = found.type === 'individual' ? found.row.boostedGuildId : null;
  const [[base], history, guilds] = await Promise.all([
    toAdminRows([found]),
    db
      .select()
      .from(schema.processedWebhooks)
      // The same expression as the index (docs/02), or it wouldn't use it.
      .where(sql`${schema.webhookSubscriptionId} = ${sub.providerSubscriptionId}`)
      .orderBy(desc(schema.processedWebhooks.receivedAt))
      .limit(100),
    briefGuilds([boosted]),
  ]);
  if (!base) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return {
    ...base,
    providerSubscriptionId: sub.providerSubscriptionId,
    providerCustomerId: found.type === 'individual' ? found.row.providerCustomerId : null,
    pastDueSince: sub.pastDueSince?.toISOString() ?? null,
    updatedAt: sub.updatedAt.toISOString(),
    boostedServer: boosted === null ? null : (guilds.get(boosted.toString()) ?? null),
    history: history.map(webhookSummary),
  };
}

// --- Stripe ---

/** Payments are asked of Stripe 25 at a time, by its cursor (`starting_after`). */
export const PAYMENTS_PER_PAGE = 25;
/**
 * How long before a charge its invoice may have been made: an invoice is paid when it's made,
 * or a few days later if the first attempt failed (docs/06, past due). One paid even later is
 * still refunded through its invoice: the refund looks it up by the payment, not by this.
 */
const INVOICE_BEFORE_CHARGE_MS = 40 * 24 * 60 * 60 * 1000;
/** The charges and invoices read around a page to put them together (one call each). */
const AROUND_A_PAGE = 100;

/** Stripe's message when it rejects something: it's shown to the staff as it comes. */
function providerDetail(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

/**
 * A call to Stripe from the panel, with its errors translated into ours: what doesn't exist,
 * 404; what Stripe rejects, 409 with its reason; the rest (it doesn't answer), 502.
 */
async function withStripe<T>(call: () => Promise<T>, notFoundCode: ErrorCode): Promise<T> {
  if (!billingAvailable) {
    throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503, {
      billing: 'Billing isn’t set up in this environment.',
    });
  }
  try {
    return await call();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const status = (error as { statusCode?: unknown }).statusCode;
    if (status === 404) throw new ApiError(notFoundCode, 404);
    if (typeof status === 'number' && status >= 400 && status < 500) {
      throw new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 409, {
        provider: providerDetail(error),
      });
    }
    logger.error({ err: error }, 'stripe: an admin panel action failed');
    throw new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 502, {
      provider: 'The payment provider isn’t responding. Try again in a moment.',
    });
  }
}

/**
 * What was charged through Polar (before 0.0.29) is history (docs/06): it's shown, but nothing
 * is done on it from here. Polar isn't called any more.
 */
function refuseHistory(found: ListedSubscription): void {
  if (found.row.provider === 'polar') {
    throw new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 409, {
      polarHistory: 'It was charged through Polar: it’s history now and can’t be changed here.',
    });
  }
}

function detailsOf(found: ListedSubscription): Record<string, unknown> {
  return {
    provider: found.row.provider,
    subscription: found.row.providerSubscriptionId,
    type: found.type,
    ...(found.type === 'individual'
      ? { user: found.row.userId.toString(), plan: found.row.plan }
      : {
          user: found.row.subscriberUserId.toString(),
          server: found.row.guildId.toString(),
          tier: found.row.tier,
        }),
  };
}

/**
 * Our copy, right after acting, read again from Stripe the way the webhook does
 * (`syncStripeSubscription`): the panel sees the change at once. If it fails, the webhook that
 * follows brings it anyway.
 */
async function applyNow(subscriptionId: string): Promise<void> {
  try {
    await syncStripeSubscription(subscriptionId);
  } catch (error) {
    logger.warn({ err: error, subscription: subscriptionId }, 'stripe: could not re-read it');
  }
}

/** Statuses after which a subscription can't be cancelled any more. */
const ENDED = new Set(['canceled', 'incomplete_expired']);

/**
 * Cancelling at the end of the period: everything stays until `current_period_end` and it
 * isn't renewed (`cancel_at_period_end`). Nothing is refunded. It's the same operation as the
 * person's own "Cancel" (`cancelAtPeriodEnd`, stripe-manage.ts): a subscription with a schedule
 * (a change at renewal) has it released first, because Stripe rejects `cancel_at_period_end`
 * on it, and the change is remembered in case it's resumed.
 */
export async function cancelSubscriptionAtPeriodEnd(
  id: bigint,
  staffId: bigint,
  reason: string,
): Promise<void> {
  const found = await subscriptionById(id);
  refuseHistory(found);
  const subscriptionId = found.row.providerSubscriptionId;
  const cancelled = await withStripe(async () => {
    const raw = await stripeManagement().retrieveSubscription(subscriptionId);
    if (raw === null) throw new ApiError(ErrorCode.UNKNOWN_SUBSCRIPTION, 404);
    const s = readManaged(raw);
    if (ENDED.has(s.status)) return false;
    if (!s.cancel_at_period_end) await cancelAtPeriodEnd(s);
    return true;
  }, ErrorCode.UNKNOWN_SUBSCRIPTION);
  await applyNow(subscriptionId);
  await recordStaffAction({
    staffId,
    action: 'subscription_cancel',
    targetType: 'subscription',
    targetId: id,
    reason,
    details: { ...detailsOf(found), ...(cancelled ? {} : { alreadyEnded: true }) },
  });
}

/**
 * Revoking: it ends now and loses its benefits, without a refund (that goes separately, from
 * its payments). Stripe cancels it without prorating anything.
 */
export async function revokeNow(id: bigint, staffId: bigint, reason: string): Promise<void> {
  const found = await subscriptionById(id);
  refuseHistory(found);
  const subscriptionId = found.row.providerSubscriptionId;
  const cancelled = await withStripe(
    () => stripeApi().cancelSubscription(subscriptionId),
    ErrorCode.UNKNOWN_SUBSCRIPTION,
  );
  await applyNow(subscriptionId);
  await recordStaffAction({
    staffId,
    action: 'subscription_revoke',
    targetType: 'subscription',
    targetId: id,
    reason,
    details: { ...detailsOf(found), ...(cancelled ? {} : { alreadyEnded: true }) },
  });
}

/** A charge's status for the panel (`billing:paymentStatus.<status>`). */
export function paymentStatusOf(charge: StripeChargeInfo): string {
  if (charge.status === 'failed' || charge.status === 'pending') return charge.status;
  if (charge.disputed) return 'disputed';
  if (charge.amountRefunded >= charge.amount) return 'refunded';
  if (charge.amountRefunded > 0) return 'partially_refunded';
  return 'paid';
}

/** Our subscriptions behind these provider ids, to link each payment to its page. */
async function oursByProviderId(ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const [individual, ofServers] = await Promise.all([
    db
      .select({
        id: schema.subscriptions.id,
        provider: schema.subscriptions.providerSubscriptionId,
      })
      .from(schema.subscriptions)
      .where(inArray(schema.subscriptions.providerSubscriptionId, unique))
      .limit(unique.length),
    db
      .select({
        id: schema.guildSubscriptions.id,
        provider: schema.guildSubscriptions.providerSubscriptionId,
      })
      .from(schema.guildSubscriptions)
      .where(inArray(schema.guildSubscriptions.providerSubscriptionId, unique))
      .limit(unique.length),
  ]);
  return new Map([...individual, ...ofServers].map((f) => [f.provider, f.id.toString()]));
}

/** Charges with the invoices they paid, as the panel shows them, newest first. */
async function toAdminPayments(
  charges: readonly StripeChargeInfo[],
  invoices: readonly StripeInvoiceInfo[],
): Promise<AdminPayment[]> {
  const invoiceOf = new Map<string, StripeInvoiceInfo>();
  for (const invoice of invoices) {
    for (const paymentIntent of invoice.paymentIntents) invoiceOf.set(paymentIntent, invoice);
  }
  const matched = charges.map((charge) => ({
    charge,
    invoice: charge.paymentIntent === null ? null : (invoiceOf.get(charge.paymentIntent) ?? null),
  }));
  const ours = await oursByProviderId(matched.flatMap((m) => m.invoice?.subscription ?? []));
  return matched
    .sort((a, b) => b.charge.createdAt - a.charge.createdAt)
    .map(({ charge, invoice }) => ({
      id: charge.id,
      createdAt: new Date(charge.createdAt).toISOString(),
      status: paymentStatusOf(charge),
      description: invoice?.description ?? charge.description ?? '',
      total: charge.amount,
      tax: invoice?.tax ?? null,
      refunded: charge.amountRefunded,
      refundable: refundableOf(charge, invoice),
      currency: charge.currency,
      invoice:
        invoice === null ? null : { id: invoice.id, number: invoice.number, url: invoice.url },
      discount: invoice?.discount ?? null,
      providerSubscriptionId: invoice?.subscription ?? null,
      subscriptionId: invoice?.subscription ? (ours.get(invoice.subscription) ?? null) : null,
      refunds: charge.refunds.map((r) => ({
        id: r.id,
        createdAt: new Date(r.createdAt).toISOString(),
        amount: r.amount,
        currency: r.currency,
        reason: r.reason ?? '',
        status: r.status,
      })),
    }));
}

async function stripeCustomerOf(userId: bigint): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.billingCustomers.stripeCustomerId })
    .from(schema.billingCustomers)
    .where(eq(schema.billingCustomers.userId, userId))
    .limit(1);
  return row?.id ?? null;
}

/**
 * A person's payments: the charges of their Stripe customer (`billing_customers`), each with the
 * invoice it paid (one more call, for the invoices around the page). Without a customer they
 * never paid through Stripe: nothing, without asking it. What they paid through Polar isn't
 * read any more (it's in Polar's dashboard).
 */
export async function userPayments(
  userId: bigint,
  after: string | undefined,
): Promise<AdminPaymentsPage> {
  const customer = await stripeCustomerOf(userId);
  if (customer === null) return { items: [], next: null };
  return withStripe(async () => {
    const page = await stripeApi().listCharges(customer, {
      limit: PAYMENTS_PER_PAGE,
      after: after?.startsWith('in_') ? undefined : after,
    });
    const times = page.items.map((c) => c.createdAt);
    const invoices =
      times.length === 0
        ? []
        : (
            await stripeApi().listInvoices(
              { customer },
              {
                limit: AROUND_A_PAGE,
                from: Math.min(...times) - INVOICE_BEFORE_CHARGE_MS,
                to: Math.max(...times),
              },
            )
          ).items;
    return {
      items: await toAdminPayments(page.items, invoices),
      next: page.hasMore ? (page.items.at(-1)?.id ?? null) : null,
    };
  }, ErrorCode.UNKNOWN_USER);
}

/**
 * A subscription's payments: its invoices by Stripe's cursor, and the charges that paid them
 * (one more call). A Polar one (history) has none here.
 */
export async function subscriptionPayments(
  id: bigint,
  after: string | undefined,
): Promise<AdminPaymentsPage> {
  const { row } = await subscriptionById(id);
  if (row.provider === 'polar') return { items: [], next: null };
  return withStripe(async () => {
    const invoices = await stripeApi().listInvoices(
      { subscription: row.providerSubscriptionId },
      { limit: PAYMENTS_PER_PAGE, after: after?.startsWith('in_') ? after : undefined },
    );
    const customer = invoices.items.find((i) => i.customer !== null)?.customer ?? null;
    const paymentIntents = new Set(invoices.items.flatMap((i) => i.paymentIntents));
    const charges =
      customer === null || paymentIntents.size === 0
        ? []
        : (
            await stripeApi().listCharges(customer, {
              limit: AROUND_A_PAGE,
              since: Math.min(...invoices.items.map((i) => i.createdAt)),
            })
          ).items.filter((c) => c.paymentIntent !== null && paymentIntents.has(c.paymentIntent));
    return {
      items: await toAdminPayments(charges, invoices.items),
      next: invoices.hasMore ? (invoices.items.at(-1)?.id ?? null) : null,
    };
  }, ErrorCode.UNKNOWN_SUBSCRIPTION);
}

/** Who a Stripe customer is, for the staff log. */
async function userOfCustomer(customer: string | null): Promise<bigint | undefined> {
  if (customer === null) return undefined;
  const [row] = await db
    .select({ userId: schema.billingCustomers.userId })
    .from(schema.billingCustomers)
    .where(eq(schema.billingCustomers.stripeCustomerId, customer))
    .limit(1);
  return row?.userId;
}

/**
 * Refunds (part of) a payment, at most what's left of it, tax included (docs/06): with a credit
 * note if it paid an invoice (subscriptions and the pass), a plain refund if not. If it's whole,
 * Stripe sends `charge.refunded` and what it paid for loses its benefits for good, through the
 * usual path (stripe-webhooks.ts).
 */
export async function refundCharge(
  chargeId: string,
  input: Refund,
  staffId: bigint,
): Promise<void> {
  const charge = await withStripe(
    () => stripeApi().retrieveCharge(chargeId),
    ErrorCode.UNKNOWN_ORDER,
  );
  if (charge?.paymentIntent == null) throw new ApiError(ErrorCode.UNKNOWN_ORDER, 404);
  const paymentIntent = charge.paymentIntent;
  const invoice = await withStripe(
    () => stripeApi().invoiceOfPayment(paymentIntent),
    ErrorCode.UNKNOWN_ORDER,
  );
  const refundable = refundableOf(charge, invoice);
  if (input.amount > refundable) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      amount: `At most ${String(refundable)} cents can be refunded.`,
    });
  }
  const via = await withStripe(
    () =>
      refundPayment({
        paymentIntent,
        invoice,
        amount: input.amount,
        reason: input.reason,
        mark: 'staff',
        comment: input.comment,
        // The same click twice (or a retry) against the same state is the same refund.
        idempotencyKey: `klang:staff:${chargeId}:${String(charge.amountRefunded)}:${String(input.amount)}`,
      }),
    ErrorCode.UNKNOWN_ORDER,
  );
  await recordStaffAction({
    staffId,
    action: 'order_refund',
    targetType: 'user',
    targetId: await userOfCustomer(charge.customer),
    reason: input.comment,
    details: {
      provider: 'stripe',
      payment: chargeId,
      invoice: invoice?.id ?? null,
      via,
      amount: input.amount,
      currency: charge.currency,
      reason: input.reason,
      subscription: invoice?.subscription ?? null,
    },
  });
}

// --- Plans gifted by the staff ---

export async function toAdminGrants(
  rows: readonly GrantRow[],
  now = Date.now(),
): Promise<AdminGrant[]> {
  const [users, guilds] = await Promise.all([
    adminUsers(rows.flatMap((f) => [f.userId, f.createdBy, f.endedBy])),
    briefGuilds(rows.map((f) => f.guildId)),
  ]);
  const userOf = (id: bigint | null) => (id === null ? null : (users.get(id.toString()) ?? null));
  return rows.map((f) => ({
    id: f.id.toString(),
    user: userOf(f.userId),
    server: f.guildId === null ? null : (guilds.get(f.guildId.toString()) ?? null),
    plan: f.plan,
    tier: f.tier === 1 || f.tier === 2 ? f.tier : null,
    reason: f.reason,
    until: f.expiresAt?.toISOString() ?? null,
    createdAt: f.createdAt.toISOString(),
    createdBy: userOf(f.createdBy),
    endedAt: f.endedAt?.toISOString() ?? null,
    removedBy: userOf(f.endedBy),
    inForce: isGrantActive(f, now),
  }));
}

export async function listGrants(filters: {
  readonly active: boolean;
  readonly before?: bigint | undefined;
}): Promise<AdminPage<AdminGrant>> {
  const now = new Date();
  const p = schema.planGrants;
  const rows = await db
    .select()
    .from(p)
    .where(
      and(
        filters.before === undefined ? undefined : lt(p.id, filters.before),
        filters.active
          ? and(isNull(p.endedAt), or(isNull(p.expiresAt), gt(p.expiresAt, now)))
          : undefined,
      ),
    )
    .orderBy(desc(p.id))
    .limit(BILLING_PAGE_SIZE);
  const items = await toAdminGrants(rows);
  return { items, next: items.length === BILLING_PAGE_SIZE ? (items.at(-1)?.id ?? null) : null };
}

/** Announces what changes when giving or removing a gift: to the user, or to the whole server. */
async function notifyGrant(sub: GrantRow): Promise<void> {
  if (sub.userId !== null) await announceSubscription(sub.userId);
  if (sub.guildId !== null) await recomputeTier(sub.guildId);
}

export async function createGrant(input: CreateGrant, staffId: bigint): Promise<AdminGrant> {
  const now = Date.now();
  const until = input.until === null ? null : new Date(input.until);
  if (until !== null && (until.getTime() <= now || until.getTime() > now + MAX_GIFT_MS)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      until: 'The end date must be in the future and no more than ten years from now.',
    });
  }
  const userId = input.userId === undefined ? null : internalId(input.userId);
  const guildId = input.guildId === undefined ? null : internalId(input.guildId);

  if (userId !== null) {
    // Nobody gifts themselves a plan: it looks bad in the audit log and isn't needed.
    if (userId === staffId) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    const [recipient] = await db
      .select({ isAnonymous: schema.users.isAnonymous, deletedAt: schema.users.deletedAt })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    if (recipient?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    // Like when subscribing (docs/06): an anonymous account lives in one browser.
    if (recipient.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 400);
  }
  if (guildId !== null) {
    const [targetGuild] = await db
      .select({ type: schema.guilds.type })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    if (targetGuild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  }

  // One live per recipient: to change it, it's removed and another given (docs/02).
  const live = await db
    .select()
    .from(schema.planGrants)
    .where(
      and(
        userId === null
          ? eq(schema.planGrants.guildId, guildId ?? 0n)
          : eq(schema.planGrants.userId, userId),
        isNull(schema.planGrants.endedAt),
      ),
    )
    .limit(20);
  if (live.some((f) => isGrantActive(f, now))) {
    throw new ApiError(ErrorCode.ALREADY_SUBSCRIBED, 409, {
      grant: 'They already have a gifted plan in force. Remove it before giving another.',
    });
  }

  const [sub] = await db
    .insert(schema.planGrants)
    .values({
      id: generate(),
      userId,
      guildId,
      plan: input.plan ?? null,
      tier: input.tier ?? null,
      reason: input.reason,
      expiresAt: until,
      createdBy: staffId,
    })
    .returning();
  if (!sub) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  await recordStaffAction({
    staffId,
    action: 'plan_grant_create',
    targetType: userId === null ? 'guild' : 'user',
    targetId: userId ?? guildId ?? undefined,
    reason: input.reason,
    details: {
      grant: sub.id.toString(),
      plan: sub.plan,
      tier: sub.tier,
      until: until?.toISOString() ?? null,
    },
  });
  await notifyGrant(sub);
  const [admin] = await toAdminGrants([sub]);
  if (!admin) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return admin;
}

export async function removeGrant(id: bigint, staffId: bigint, reason: string): Promise<void> {
  const [sub] = await db
    .update(schema.planGrants)
    .set({ endedAt: new Date(), endedBy: staffId })
    .where(and(eq(schema.planGrants.id, id), isNull(schema.planGrants.endedAt)))
    .returning();
  if (!sub) throw new ApiError(ErrorCode.UNKNOWN_GRANT, 404);
  await recordStaffAction({
    staffId,
    action: 'plan_grant_revoke',
    targetType: sub.userId === null ? 'guild' : 'user',
    targetId: sub.userId ?? sub.guildId ?? undefined,
    reason,
    details: { grant: sub.id.toString(), plan: sub.plan, tier: sub.tier },
  });
  await notifyGrant(sub);
}

// --- What's shown on the details pages ---

export async function userBilling(userId: bigint): Promise<AdminUserBilling> {
  const [plan, individualSubs, guildSubs, gifts] = await Promise.all([
    planOf(db, userId),
    db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, userId))
      .orderBy(desc(schema.subscriptions.id))
      .limit(50),
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.subscriberUserId, userId))
      .orderBy(desc(schema.guildSubscriptions.id))
      .limit(100),
    db
      .select()
      .from(schema.planGrants)
      .where(eq(schema.planGrants.userId, userId))
      .orderBy(desc(schema.planGrants.id))
      .limit(50),
  ]);
  return {
    plan,
    subscriptions: await toAdminRows(merge(individualSubs, guildSubs)),
    grants: await toAdminGrants(gifts),
  };
}

export async function guildBilling(guildId: bigint): Promise<AdminServerBilling> {
  const [[guild], guildSubs, boosts, gifts] = await Promise.all([
    db
      .select({ tier: schema.guilds.tier, tierExpiresAt: schema.guilds.tierExpiresAt })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
      .limit(1),
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.guildId, guildId))
      .orderBy(desc(schema.guildSubscriptions.id))
      .limit(100),
    db
      .select()
      .from(schema.subscriptions)
      .where(
        and(eq(schema.subscriptions.boostedGuildId, guildId), eq(schema.subscriptions.plan, 'pro')),
      )
      .limit(100),
    db
      .select()
      .from(schema.planGrants)
      .where(eq(schema.planGrants.guildId, guildId))
      .orderBy(desc(schema.planGrants.id))
      .limit(50),
  ]);
  if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  const now = Date.now();
  const currentTier = effectiveTier(guild, now);
  const withTier = await adminUsers(boosts.filter((b) => hasBenefits(b, now)).map((b) => b.userId));
  return {
    tier: currentTier,
    tierExpiresAt: currentTier === 0 ? null : (guild.tierExpiresAt?.toISOString() ?? null),
    subscriptions: await toAdminRows(merge([], guildSubs)),
    boostedBy: [...withTier.values()],
    grants: await toAdminGrants(gifts),
  };
}

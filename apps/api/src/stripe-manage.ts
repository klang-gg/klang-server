/**
 * Managing a Stripe subscription from Klang (Klang 0.0.29, docs/06, "Cambiar de plan"): what
 * Polar's `subscriptions.update` did, done with Stripe's pieces.
 *
 * - **Now** (upgrading, or monthly → yearly): `subscriptions.update` with the new price and
 *   `proration_behavior: always_invoice` (the difference is charged at once) and
 *   `payment_behavior: error_if_incomplete` (if Stripe can't charge it, nothing changes).
 * - **At renewal** (downgrading, yearly → monthly): a *subscription schedule* with two phases, the
 *   current price until the end of the period and the new one after (`end_behavior: release`:
 *   once the new phase has run its first period, the subscription goes on by itself). Undoing it
 *   is releasing the schedule. It's what Polar called `pending_update`.
 * - **Cancelling the renewal** (`cancel_at_period_end`) releases a schedule first (Stripe doesn't
 *   let a scheduled subscription be cancelled directly) and remembers the scheduled change in the
 *   subscription's metadata (`klang_resume_change`), so **resuming** schedules it again, as with
 *   Polar.
 * - **A discount code** (0.0.30) stays: an upgrade keeps the subscription's discounts, and the
 *   schedule's phases reuse them by id (a schedule update that omits them takes them off at once,
 *   seen in test mode).
 *
 * The calls are behind `StripeManagementApi` so the tests can put a fake Stripe in their place
 * (`replaceStripeManagementForTests`); what to send is built by pure functions, tested alone.
 */
import { isServerProduct, type BillingTerm, type Interval } from '@klang/shared';
import type Stripe from 'stripe';
import { z } from 'zod';

import { stripeApi } from './stripe-api.js';
import { priceIdOf } from './stripe-catalog.js';
import { billingAvailable, catalogOf, lookupKeyOf, stripe, type LookupKey } from './stripe.js';

/** The metadata key where a cancelled subscription keeps the change it had scheduled. */
export const RESUME_CHANGE_KEY = 'klang_resume_change';

/** What's expanded on every read: the schedule with its phases' prices (`pending_*`). */
const EXPAND = ['schedule.phases.items.price'];

// --- What's read of a subscription ---

const priceSchema = z.union([
  z.string(),
  z.object({ id: z.string(), lookup_key: z.string().nullish() }),
]);

const phaseSchema = z.object({
  start_date: z.number(),
  end_date: z.number().nullish(),
  currency: z.string().nullish(),
  automatic_tax: z.object({ enabled: z.boolean() }).nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
  items: z.array(z.object({ price: priceSchema, quantity: z.number().int().nullish() })),
});

const scheduleSchema = z.object({
  id: z.string(),
  current_phase: z.object({ start_date: z.number(), end_date: z.number() }).nullish(),
  phases: z.array(phaseSchema),
});
export type ManagedSchedule = z.infer<typeof scheduleSchema>;

const subscriptionSchema = z.object({
  id: z.string(),
  status: z.string(),
  cancel_at_period_end: z.boolean(),
  currency: z.string(),
  metadata: z.record(z.string(), z.string()).nullish(),
  items: z.object({
    data: z
      .array(
        z.object({
          id: z.string(),
          current_period_start: z.number().int(),
          current_period_end: z.number().int(),
          price: z.object({ id: z.string(), lookup_key: z.string().nullish() }),
        }),
      )
      .min(1),
  }),
  schedule: z.union([z.string(), scheduleSchema]).nullish(),
  /** Its discounts (a code typed at checkout, 0.0.30): ids, or expanded. */
  discounts: z.array(z.union([z.string(), z.object({ id: z.string() })])).nullish(),
});
export type ManagedSubscription = z.infer<typeof subscriptionSchema>;

/** A Stripe subscription as management reads it; throws if it doesn't have that shape. */
export function readManaged(raw: unknown): ManagedSubscription {
  return subscriptionSchema.parse(raw);
}

/** Its one item (Klang sells one price per subscription). */
export function itemOf(s: ManagedSubscription): ManagedSubscription['items']['data'][number] {
  const item = s.items.data[0];
  if (!item) throw new Error(`Stripe subscription ${s.id} without items.`);
  return item;
}

function lookupKeyOfPrice(price: z.infer<typeof priceSchema>): string | null {
  return typeof price === 'string' ? null : (price.lookup_key ?? null);
}

/**
 * The change a schedule has for after the current phase (the same reading as the webhooks'
 * `pendingOf`), as a lookup key, or null. Only one of the same family and different from now.
 */
export function scheduledChangeOf(s: ManagedSubscription): LookupKey | null {
  if (!s.schedule || typeof s.schedule === 'string') return null;
  const current = catalogOf(itemOf(s).price.lookup_key);
  const after = s.schedule.current_phase?.end_date;
  if (current?.kind !== 'subscription' || after === undefined) return null;
  const next = s.schedule.phases
    .filter((phase) => phase.start_date >= after)
    .sort((a, b) => a.start_date - b.start_date)[0];
  const price = next?.items[0]?.price;
  const target = catalogOf(price === undefined ? null : lookupKeyOfPrice(price));
  if (target?.kind !== 'subscription') return null;
  if (isServerProduct(target.product) !== isServerProduct(current.product)) return null;
  if (target.product === current.product && target.interval === current.interval) return null;
  return lookupKeyOf(target.product, target.interval);
}

/**
 * The change a cancelled subscription remembers for when it's resumed (`RESUME_CHANGE_KEY`), if
 * it still makes sense: a price of ours, of the same family, different from the current one.
 */
export function rememberedChangeOf(s: ManagedSubscription): BillingTerm | null {
  const current = catalogOf(itemOf(s).price.lookup_key);
  const remembered = catalogOf(s.metadata?.[RESUME_CHANGE_KEY] ?? null);
  if (current?.kind !== 'subscription' || remembered?.kind !== 'subscription') return null;
  if (isServerProduct(current.product) !== isServerProduct(remembered.product)) return null;
  if (current.product === remembered.product && current.interval === remembered.interval) {
    return null;
  }
  return { product: remembered.product, interval: remembered.interval };
}

// --- What's sent ---

/**
 * The update of a change applied now. The difference is invoiced and charged at once
 * (`always_invoice`). With a different interval the period starts again today
 * (`billing_cycle_anchor.type: now`): left alone, this API version keeps the old anchor and the new
 * year would have started on the day of the first purchase (seen in test mode). If the
 * charge can't be made (a declined card, an authentication the person isn't there to give),
 * `error_if_incomplete` makes Stripe answer 402 and leave the subscription as it was: Klang says
 * so and changes nothing, as with Polar. (`pending_if_incomplete` would leave the change waiting
 * for a payment the web would have to confirm: more pieces for a rare case.)
 */
export function upgradeParams(
  s: ManagedSubscription,
  priceId: string,
  target: BillingTerm,
): Stripe.SubscriptionUpdateParams {
  const current = catalogOf(itemOf(s).price.lookup_key);
  const newInterval = current?.kind === 'subscription' && current.interval !== target.interval;
  return {
    items: [{ id: itemOf(s).id, price: priceId, quantity: 1 }],
    ...(newInterval ? { billing_cycle_anchor: { type: 'now' } } : {}),
    proration_behavior: 'always_invoice',
    payment_behavior: 'error_if_incomplete',
    metadata: { product: target.product },
    expand: EXPAND,
  };
}

/**
 * The subscription's discounts as a schedule phase keeps them: by id (`discount`), so it's the
 * same discount with the same end. Passing the coupon instead would redeem it again and restart
 * a "for 3 months" one; leaving them out takes them off the subscription at once (both seen in
 * test mode, 0.0.30). Nothing when there are none.
 */
export function phaseDiscountsOf(
  s: ManagedSubscription,
): { readonly discounts: { readonly discount: string }[] } | Record<string, never> {
  const ids = (s.discounts ?? []).map((d) => (typeof d === 'string' ? d : d.id));
  return ids.length === 0 ? {} : { discounts: ids.map((discount) => ({ discount })) };
}

/**
 * The schedule's two phases for a change at renewal: the current price until the period ends,
 * then the new one for one period, after which the schedule lets the subscription go
 * (`release`) and it renews by itself with the new price. Stripe unsets what an update omits, so
 * the current phase keeps its start, its currency, its automatic tax and its metadata; nothing
 * is prorated (`proration_behavior: none`): nothing changes until the renewal. Both phases keep
 * the subscription's discounts (`phaseDiscountsOf`); one that ends on its date ends there.
 */
export function renewalScheduleParams(
  s: ManagedSubscription,
  schedule: ManagedSchedule,
  priceId: string,
  target: { readonly product: BillingTerm['product']; readonly interval: Interval },
): Stripe.SubscriptionScheduleUpdateParams {
  const item = itemOf(s);
  const start = schedule.current_phase?.start_date ?? item.current_period_start;
  const current = schedule.phases.find((phase) => phase.start_date === start);
  const metadata = { ...(current?.metadata ?? {}) };
  return {
    end_behavior: 'release',
    proration_behavior: 'none',
    phases: [
      {
        items: [{ price: item.price.id, quantity: 1 }],
        start_date: start,
        end_date: item.current_period_end,
        currency: s.currency,
        automatic_tax: { enabled: current?.automatic_tax?.enabled ?? true },
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...phaseDiscountsOf(s),
      },
      {
        items: [{ price: priceId, quantity: 1 }],
        duration: { interval: target.interval, interval_count: 1 },
        currency: s.currency,
        automatic_tax: { enabled: current?.automatic_tax?.enabled ?? true },
        metadata: { ...metadata, product: target.product },
        proration_behavior: 'none',
        ...phaseDiscountsOf(s),
      },
    ],
  };
}

/**
 * What Stripe would invoice now for a change applied now (`upgradeParams`), for the confirmation
 * (0.0.30): the same items, proration and anchor, at this second. With a discount code the
 * amount isn't the list prices' (`approximateCharge`): this is Stripe's own.
 */
export function previewParams(
  s: ManagedSubscription,
  priceId: string,
  target: BillingTerm,
  now: number,
): Stripe.InvoiceCreatePreviewParams {
  const current = catalogOf(itemOf(s).price.lookup_key);
  const newInterval = current?.kind === 'subscription' && current.interval !== target.interval;
  return {
    subscription: s.id,
    subscription_details: {
      items: [{ id: itemOf(s).id, price: priceId, quantity: 1 }],
      ...(newInterval ? { billing_cycle_anchor: { type: 'now' } } : {}),
      proration_behavior: 'always_invoice',
      proration_date: Math.floor(now / 1000),
    },
  };
}

// --- The calls ---

export interface StripeManagementApi {
  /** The id of the price on sale for a lookup key (the catalogue, 5 minutes of memory). */
  priceIdOf(lookupKey: LookupKey): Promise<string>;
  /** The subscription now, with its schedule's phases and prices; null if Stripe doesn't have it. */
  retrieveSubscription(id: string): Promise<unknown>;
  /** `subscriptions.update`; returns the subscription as it's left (expanded as the read). */
  updateSubscription(id: string, params: Stripe.SubscriptionUpdateParams): Promise<unknown>;
  /** A schedule for a subscription that doesn't have one (`from_subscription`). */
  createSchedule(subscriptionId: string): Promise<unknown>;
  updateSchedule(id: string, params: Stripe.SubscriptionScheduleUpdateParams): Promise<void>;
  /** Lets the subscription go: its remaining phases don't happen. */
  releaseSchedule(id: string): Promise<void>;
  /** What an invoice would charge (`invoices.createPreview`): its amount due and currency. */
  previewInvoice(
    params: Stripe.InvoiceCreatePreviewParams,
  ): Promise<{ readonly amountDue: number; readonly currency: string }>;
}

const live: StripeManagementApi = {
  priceIdOf,
  retrieveSubscription: (id) => stripeApi().retrieveSubscription(id),
  updateSubscription: (id, params) => stripe().subscriptions.update(id, params),
  createSchedule: (subscriptionId) =>
    stripe().subscriptionSchedules.create({ from_subscription: subscriptionId }),
  async updateSchedule(id, params) {
    await stripe().subscriptionSchedules.update(id, params);
  },
  async releaseSchedule(id) {
    await stripe().subscriptionSchedules.release(id);
  },
  async previewInvoice(params) {
    const invoice = await stripe().invoices.createPreview(params);
    return { amountDue: invoice.amount_due, currency: invoice.currency };
  },
};

let current: StripeManagementApi = live;
let faked = false;

/** The calls in use: Stripe's, or the tests' fake. */
export function stripeManagement(): StripeManagementApi {
  return current;
}

/** Whether there's a Stripe to manage with: the real one (not `dev`), or the tests' fake. */
export function managementAvailable(): boolean {
  return billingAvailable || faked;
}

/**
 * For the tests that manage subscriptions in their own process (manage-subscription.test.ts):
 * what isn't given fails loudly, so a test never reaches the network. Returns how to undo it.
 */
export function replaceStripeManagementForTests(fake: Partial<StripeManagementApi>): () => void {
  const missing = (name: string) => () => {
    throw new Error(`The fake Stripe doesn't have ${name}.`);
  };
  current = {
    priceIdOf: fake.priceIdOf ?? missing('priceIdOf'),
    retrieveSubscription: fake.retrieveSubscription ?? missing('retrieveSubscription'),
    updateSubscription: fake.updateSubscription ?? missing('updateSubscription'),
    createSchedule: fake.createSchedule ?? missing('createSchedule'),
    updateSchedule: fake.updateSchedule ?? missing('updateSchedule'),
    releaseSchedule: fake.releaseSchedule ?? missing('releaseSchedule'),
    previewInvoice: fake.previewInvoice ?? missing('previewInvoice'),
  };
  faked = true;
  return () => {
    current = live;
    faked = false;
  };
}

// --- The operations ---

/** The subscription as Stripe has it now; throws if Stripe doesn't have it. */
export async function readSubscription(id: string): Promise<ManagedSubscription> {
  const raw = await stripeManagement().retrieveSubscription(id);
  if (raw === null) throw new Error(`Stripe doesn't have the subscription ${id}.`);
  return readManaged(raw);
}

/** Releases the schedule a subscription has, if any. */
async function release(s: ManagedSubscription): Promise<void> {
  if (!s.schedule) return;
  await stripeManagement().releaseSchedule(
    typeof s.schedule === 'string' ? s.schedule : s.schedule.id,
  );
}

/**
 * Upgrades now and returns the subscription as it's left. A schedule goes first: a change
 * applied now replaces whatever was scheduled (as with Polar), and Stripe doesn't let a
 * scheduled subscription change by itself. (If the charge then fails, the scheduled change is
 * gone: it can be scheduled again.)
 */
export async function changeNow(s: ManagedSubscription, target: BillingTerm): Promise<unknown> {
  const priceId = await stripeManagement().priceIdOf(lookupKeyOf(target.product, target.interval));
  await release(s);
  return stripeManagement().updateSubscription(s.id, upgradeParams(s, priceId, target));
}

/**
 * Schedules a change for the renewal: a new schedule, or the one it has, rewritten (a scheduled
 * change replaces the previous one). Returns nothing: the subscription is read again after.
 */
export async function changeAtRenewal(s: ManagedSubscription, target: BillingTerm): Promise<void> {
  const api = stripeManagement();
  const [priceId, schedule] = await Promise.all([
    api.priceIdOf(lookupKeyOf(target.product, target.interval)),
    s.schedule && typeof s.schedule !== 'string'
      ? Promise.resolve(s.schedule)
      : api.createSchedule(s.id).then((raw) => scheduleSchema.parse(raw)),
  ]);
  await api.updateSchedule(schedule.id, renewalScheduleParams(s, schedule, priceId, target));
}

/**
 * What changing now would charge, as Stripe computes it (0.0.30): the confirmation shows it
 * when it isn't what `approximateCharge` says (a discount code).
 */
export async function previewChangeNow(
  s: ManagedSubscription,
  target: BillingTerm,
  now = Date.now(),
): Promise<{ readonly amountDue: number; readonly currency: string }> {
  const priceId = await stripeManagement().priceIdOf(lookupKeyOf(target.product, target.interval));
  return stripeManagement().previewInvoice(previewParams(s, priceId, target, now));
}

/** Undoes a scheduled change. */
export async function undoChange(s: ManagedSubscription): Promise<void> {
  await release(s);
}

/**
 * Cancels the renewal, remembering the scheduled change (if any) for a resume. Returns the
 * subscription as it's left.
 */
export async function cancelAtPeriodEnd(s: ManagedSubscription): Promise<unknown> {
  const scheduled = scheduledChangeOf(s);
  await release(s);
  return stripeManagement().updateSubscription(s.id, {
    cancel_at_period_end: true,
    metadata: { [RESUME_CHANGE_KEY]: scheduled ?? '' },
    expand: EXPAND,
  });
}

/**
 * Resumes the renewal and schedules again the change it remembered. Returns the subscription
 * as it's left, or null if a change was scheduled (it has to be read again).
 */
export async function resume(s: ManagedSubscription): Promise<unknown> {
  const remembered = rememberedChangeOf(s);
  const resumed = await stripeManagement().updateSubscription(s.id, {
    cancel_at_period_end: false,
    // An empty value deletes the key.
    metadata: { [RESUME_CHANGE_KEY]: '' },
    expand: EXPAND,
  });
  if (remembered === null) return resumed;
  await changeAtRenewal(readManaged(resumed), remembered);
  return null;
}

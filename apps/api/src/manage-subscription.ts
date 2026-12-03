/**
 * Managing a subscription from Klang (docs/06, "Cambiar de plan"): changing plan or tier,
 * cancelling the renewal, resuming it and undoing a scheduled change. Since 0.0.29, with Stripe
 * (stripe-manage.ts); a subscription paid through Polar is read-only history.
 *
 * Which change applies now and which at renewal is decided by `decidePlanChange`, from
 * `@klang/shared`, the same one the web uses to explain it before confirming. What Stripe
 * returns is applied right away with the same code as the webhook (`applyStripeSubscription`):
 * the screen changes without waiting for the webhook, and when it arrives it reads the
 * subscription again, which says the same.
 */
import { and, eq, mySubscriptionRow, overturePassOf, schema, hasBenefits } from '@klang/db';
import {
  ErrorCode,
  decidePlanChange,
  isServerProduct,
  type Billing,
  type BillingTerm,
  type ChangePreview,
  type SubscriptionChangeRefusal,
} from '@klang/shared';
import Stripe from 'stripe';

import { billingUnavailable, billingOf } from './billing.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import {
  cancelAtPeriodEnd,
  changeAtRenewal,
  changeNow,
  managementAvailable,
  previewChangeNow,
  readSubscription,
  resume,
  undoChange,
  type ManagedSubscription,
} from './stripe-manage.js';
import { applyStripeSubscription, syncStripeSubscription } from './stripe-webhooks.js';
import { assertNotLimited, type AccountState } from './validity.js';

type IndividualRow = typeof schema.subscriptions.$inferSelect;
type GuildRow = typeof schema.guildSubscriptions.$inferSelect;

type Found =
  | { readonly kind: 'individual'; readonly row: IndividualRow }
  | { readonly kind: 'guild'; readonly row: GuildRow };

/**
 * Why it can't be done: it goes in `details.reason` and the web explains it. In English from
 * 0.0.21: the 0.0.20 web shows its generic message for one it doesn't know (docs/17).
 */
function notAllowed(reason: SubscriptionChangeRefusal): ApiError {
  return new ApiError(ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED, 409, { reason });
}

/**
 * The one you manage: your paid individual plan (`guildId` null) or the one you pay for in
 * that server. Only with perks: a finished one isn't managed anymore, it's bought again. A
 * server's one is managed even if you're no longer in it: you pay for it.
 */
async function find(userId: bigint, guildId: bigint | null): Promise<Found> {
  if (guildId === null) {
    const row = await mySubscriptionRow(db, userId);
    if (!row || !hasBenefits(row)) throw new ApiError(ErrorCode.UNKNOWN_SUBSCRIPTION, 404);
    return { kind: 'individual', row };
  }
  const rows = await db
    .select()
    .from(schema.guildSubscriptions)
    .where(
      and(
        eq(schema.guildSubscriptions.guildId, guildId),
        eq(schema.guildSubscriptions.subscriberUserId, userId),
      ),
    )
    .limit(20);
  const live = rows.filter((f) => hasBenefits(f)).sort((a, b) => (a.id > b.id ? -1 : 1))[0];
  if (!live) throw new ApiError(ErrorCode.UNKNOWN_SUBSCRIPTION, 404);
  return { kind: 'guild', row: live };
}

function termOf(e: Found): BillingTerm {
  return {
    product: e.kind === 'individual' ? e.row.plan : e.row.tier === 2 ? 'tier2' : 'tier1',
    interval: e.row.recurringInterval,
  };
}

/**
 * What Stripe says when it can't, translated. A declined charge (402, `error_if_incomplete`)
 * changed nothing: `paymentFailed`, and the card is fixed in the portal. Another refusal
 * (Stripe's 4xx) is a 409 that names Stripe; Stripe down or slow, 502.
 */
export function stripeRefusal(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const status = error instanceof Stripe.errors.StripeError ? error.statusCode : undefined;
  if (error instanceof Stripe.errors.StripeCardError || status === 402) {
    logger.info({ err: error }, 'stripe: a subscription change could not be charged');
    return notAllowed('paymentFailed');
  }
  if (typeof status === 'number' && status >= 400 && status < 500) {
    logger.warn({ err: error }, 'stripe: could not manage the subscription');
    return new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 409, {
      stripe: 'Stripe couldn’t make that change.',
    });
  }
  logger.error({ err: error }, 'stripe: failed while managing a subscription');
  return new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 502, {
    stripe: 'Stripe isn’t responding. Try again in a moment.',
  });
}

/**
 * Reads the subscription from Stripe, does the change and applies how it's left. `run` returns
 * the subscription as Stripe left it, or null when it has to be read again (a schedule changed:
 * `subscriptionSchedules.update` doesn't return the subscription). Without Stripe in this
 * environment, 503: everything that can be said without it (you don't have it, it's cancelled,
 * that change isn't offered) has already been said.
 *
 * What's applied carries as its version the moment Stripe answered: a webhook's read that
 * started before can't overwrite it, and one that starts after reads at least this.
 */
async function withStripe(
  e: Found,
  run: (s: ManagedSubscription) => Promise<unknown>,
): Promise<void> {
  if (!managementAvailable()) billingUnavailable();
  try {
    const s = await readSubscription(e.row.providerSubscriptionId);
    const after = await run(s);
    if (after === null) await syncStripeSubscription(s.id);
    else await applyStripeSubscription(after, new Date());
  } catch (error) {
    throw stripeRefusal(error);
  }
}

/** A schedule changed: nothing to apply from the call itself, it's read again. */
const readAgain =
  (change: (s: ManagedSubscription) => Promise<void>) =>
  async (s: ManagedSubscription): Promise<null> => {
    await change(s);
    return null;
  };

/** Polar's subscriptions are history since 0.0.29: they're not managed any more. */
function assertStripe(e: Found): void {
  if (e.row.provider !== 'stripe') throw notAllowed('previousProvider');
}

/**
 * PUT /api/v1/billing/subscription and /billing/guilds/:guildId/subscription: moving to
 * another plan or tier, or to another interval. The same thing one already has with a
 * scheduled change undoes it ("I'll stay as I am").
 */
export async function changeTerm(
  userId: bigint,
  guildId: bigint | null,
  target: BillingTerm,
  /**
   * A `purchases` limit (docs/02, limiting features): moving up is buying, so it's checked
   * before calling Stripe; moving down or changing the interval at renewal isn't.
   */
  account: Pick<AccountState, 'limits'> = { limits: [] },
): Promise<Billing> {
  if (isServerProduct(target.product) !== (guildId !== null)) throw notAllowed('otherFamily');
  const e = await find(userId, guildId);
  assertStripe(e);
  // With the pass one already has Pro: buying it revoked what was being paid (docs/06).
  if (e.kind === 'individual' && (await overturePassOf(db, userId)) !== null)
    throw notAllowed('withPass');
  // A cancelled one is resumed first; an unpaid one, after paying.
  if (e.row.status === 'canceled') throw notAllowed('canceled');
  if (e.row.status === 'past_due') throw notAllowed('unpaid');

  const decision = decidePlanChange(termOf(e), target);
  switch (decision.kind) {
    case 'notPossible':
      throw notAllowed(decision.reason);
    case 'same':
      if (e.row.pendingProduct !== null) await withStripe(e, readAgain(undoChange));
      break;
    case 'now':
      // The difference is charged now and the new one is had from this moment.
      assertNotLimited(account, 'purchases');
      await withStripe(e, (s) => changeNow(s, target));
      break;
    case 'atRenewal':
      // What's been paid is enjoyed to the end; at renewal, Stripe charges the new one.
      await withStripe(
        e,
        readAgain((s) => changeAtRenewal(s, target)),
      );
      break;
  }
  return billingOf(userId);
}

/**
 * POST …/cancel: it isn't renewed. Everything is kept until the end of the period and nothing
 * is refunded (docs/06, cancellation). What was scheduled for the renewal is remembered in
 * Stripe, in case it's resumed, but isn't shown: it won't happen.
 */
export async function cancelRenewal(userId: bigint, guildId: bigint | null): Promise<Billing> {
  const e = await find(userId, guildId);
  assertStripe(e);
  if (e.row.status !== 'canceled') await withStripe(e, cancelAtPeriodEnd);
  return billingOf(userId);
}

/**
 * POST …/resume: the cancelled one renews again, charging nothing until the renewal; what was
 * scheduled is scheduled again.
 */
export async function resumeRenewal(userId: bigint, guildId: bigint | null): Promise<Billing> {
  const e = await find(userId, guildId);
  assertStripe(e);
  if (e.row.status === 'canceled') await withStripe(e, resume);
  return billingOf(userId);
}

/** DELETE …/pending-change: it stays as it is; what's scheduled doesn't happen. */
export async function undoPendingChange(userId: bigint, guildId: bigint | null): Promise<Billing> {
  const e = await find(userId, guildId);
  assertStripe(e);
  if (e.row.pendingProduct !== null) await withStripe(e, readAgain(undoChange));
  return billingOf(userId);
}

/**
 * GET …/preview (0.0.30): what Stripe would charge now for that change, for the confirmation.
 * Two calls to Stripe (the subscription and the preview); the web doesn't wait for it, it shows
 * `approximateCharge` meanwhile. A change that charges nothing now is 0 without asking Stripe.
 */
export async function previewChange(
  userId: bigint,
  guildId: bigint | null,
  target: BillingTerm,
): Promise<ChangePreview> {
  if (isServerProduct(target.product) !== (guildId !== null)) throw notAllowed('otherFamily');
  const e = await find(userId, guildId);
  assertStripe(e);
  const decision = decidePlanChange(termOf(e), target);
  if (decision.kind === 'notPossible') throw notAllowed(decision.reason);
  if (decision.kind !== 'now') return { amount: 0, currency: e.row.currency };
  if (!managementAvailable()) billingUnavailable();
  try {
    const preview = await previewChangeNow(
      await readSubscription(e.row.providerSubscriptionId),
      target,
    );
    return { amount: preview.amountDue, currency: preview.currency };
  } catch (error) {
    throw stripeRefusal(error);
  }
}

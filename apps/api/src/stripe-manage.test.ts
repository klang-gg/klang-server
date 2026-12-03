import { ErrorCode } from '@klang/shared';
import { stripePrice, stripeSubscription, stripeTime } from '@klang/shared/stripe-testing';
import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';

import { ApiError } from './errors.js';
import { stripeRefusal } from './manage-subscription.js';
import {
  RESUME_CHANGE_KEY,
  phaseDiscountsOf,
  previewParams,
  readManaged,
  rememberedChangeOf,
  renewalScheduleParams,
  scheduledChangeOf,
  upgradeParams,
  type ManagedSchedule,
} from './stripe-manage.js';
import { portalConfigurationParams, portalLocale, settingsUrl } from './stripe-portal.js';

/**
 * What Klang sends Stripe to manage a subscription (Klang 0.0.29, docs/06, "Cambiar de plan"),
 * without the network: the pure pieces of stripe-manage.ts, the errors and the portal's
 * configuration. What Stripe then does with them is checked in manage-subscription-live.test.ts.
 */
const DAY = 24 * 60 * 60;
const START = stripeTime() - 10 * DAY;
const END = START + 30 * DAY;

function price(lookupKey: string) {
  return stripePrice({ lookupKey, unitAmount: 499, id: `price_${lookupKey}`, currency: 'eur' });
}

function subscription(lookupKey: string, extra: Record<string, unknown> = {}) {
  return readManaged(
    stripeSubscription({
      id: 'sub_1',
      customer: 'cus_1',
      price: price(lookupKey),
      currentPeriodStart: START,
      currentPeriodEnd: END,
      metadata: { userId: '1', product: lookupKey.split('_')[0] ?? '' },
      extra: { currency: 'usd', ...extra },
    }),
  );
}

function schedule(phases: { start: number; end: number; lookupKey: string }[]): ManagedSchedule {
  return {
    id: 'sub_sched_1',
    current_phase: { start_date: START, end_date: END },
    phases: phases.map((p) => ({
      start_date: p.start,
      end_date: p.end,
      currency: 'usd',
      automatic_tax: { enabled: true },
      metadata: {},
      items: [{ price: { id: `price_${p.lookupKey}`, lookup_key: p.lookupKey }, quantity: 1 }],
    })),
  };
}

describe('upgrading now', () => {
  it('the new price on the same item, the difference invoiced at once, nothing if it can’t be charged', () => {
    const s = subscription('plus_month');
    const params = upgradeParams(s, 'price_pro_month', { product: 'pro', interval: 'month' });
    expect(params.items).toEqual([
      { id: s.items.data[0]?.id, price: 'price_pro_month', quantity: 1 },
    ]);
    expect(params.proration_behavior).toBe('always_invoice');
    expect(params.payment_behavior).toBe('error_if_incomplete');
    expect(params.metadata).toEqual({ product: 'pro' });
    expect(params.expand).toEqual(['schedule.phases.items.price']);
    // Same interval: the renewal doesn't move.
    expect(params.billing_cycle_anchor).toBeUndefined();
  });

  it('to yearly: the period starts again today', () => {
    const s = subscription('plus_month');
    const params = upgradeParams(s, 'price_pro_year', { product: 'pro', interval: 'year' });
    expect(params.billing_cycle_anchor).toEqual({ type: 'now' });
    expect(params.proration_behavior).toBe('always_invoice');
  });
});

describe('a change at renewal', () => {
  it('two phases: the current price until the period ends, then the new one for a period, then released', () => {
    const s = subscription('pro_month');
    const params = renewalScheduleParams(
      s,
      schedule([{ start: START, end: END, lookupKey: 'pro_month' }]),
      'price_plus_year',
      { product: 'plus', interval: 'year' },
    );
    expect(params.end_behavior).toBe('release');
    expect(params.proration_behavior).toBe('none');
    expect(params.phases).toEqual([
      {
        items: [{ price: 'price_pro_month', quantity: 1 }],
        start_date: START,
        end_date: END,
        currency: 'usd',
        automatic_tax: { enabled: true },
      },
      {
        items: [{ price: 'price_plus_year', quantity: 1 }],
        duration: { interval: 'year', interval_count: 1 },
        currency: 'usd',
        automatic_tax: { enabled: true },
        metadata: { product: 'plus' },
        proration_behavior: 'none',
      },
    ]);
  });

  it('a schedule that already has a change is rewritten: the old next phase goes', () => {
    const s = subscription('pro_month');
    const params = renewalScheduleParams(
      s,
      schedule([
        { start: START, end: END, lookupKey: 'pro_month' },
        { start: END, end: END + 30 * DAY, lookupKey: 'plus_month' },
      ]),
      'price_plus_year',
      { product: 'plus', interval: 'year' },
    );
    expect(params.phases).toHaveLength(2);
    expect(params.phases?.[1]?.items[0]?.price).toBe('price_plus_year');
  });

  it('what the schedule has scheduled, read back as the webhooks read it', () => {
    const none = subscription('pro_month');
    expect(scheduledChangeOf(none)).toBeNull();
    const scheduled = subscription('pro_month', {
      schedule: schedule([
        { start: START, end: END, lookupKey: 'pro_month' },
        { start: END, end: END + 30 * DAY, lookupKey: 'plus_month' },
      ]),
    });
    expect(scheduledChangeOf(scheduled)).toBe('plus_month');
    // In its second phase already (the change happened): nothing more is scheduled.
    const running = subscription('plus_month', {
      schedule: {
        ...schedule([
          { start: START - 30 * DAY, end: START, lookupKey: 'pro_month' },
          { start: START, end: END, lookupKey: 'plus_month' },
        ]),
      },
    });
    expect(scheduledChangeOf(running)).toBeNull();
    // A tier scheduled on a plan isn't ours to keep.
    const otherFamily = subscription('pro_month', {
      schedule: schedule([
        { start: START, end: END, lookupKey: 'pro_month' },
        { start: END, end: END + 30 * DAY, lookupKey: 'tier1_month' },
      ]),
    });
    expect(scheduledChangeOf(otherFamily)).toBeNull();
  });
});

describe('a discount code (0.0.30)', () => {
  it('both phases of a change at renewal keep the subscription’s discount, by id', () => {
    const s = subscription('pro_month', { discounts: ['di_1'] });
    const params = renewalScheduleParams(
      s,
      schedule([{ start: START, end: END, lookupKey: 'pro_month' }]),
      'price_plus_month',
      { product: 'plus', interval: 'month' },
    );
    expect(params.phases?.map((phase) => phase.discounts)).toEqual([
      [{ discount: 'di_1' }],
      [{ discount: 'di_1' }],
    ]);
    // Expanded or not, the same; without one, nothing is sent (as before 0.0.30).
    expect(phaseDiscountsOf(subscription('pro_month', { discounts: [{ id: 'di_2' }] }))).toEqual({
      discounts: [{ discount: 'di_2' }],
    });
    expect(phaseDiscountsOf(subscription('pro_month', { discounts: [] }))).toEqual({});
    expect(phaseDiscountsOf(subscription('pro_month'))).toEqual({});
  });

  it('the preview of a change now is the upgrade’s, at this second', () => {
    const s = subscription('plus_month');
    const now = (START + 5 * DAY) * 1000;
    expect(previewParams(s, 'price_pro_month', { product: 'pro', interval: 'month' }, now)).toEqual(
      {
        subscription: 'sub_1',
        subscription_details: {
          items: [{ id: s.items.data[0]?.id, price: 'price_pro_month', quantity: 1 }],
          proration_behavior: 'always_invoice',
          proration_date: START + 5 * DAY,
        },
      },
    );
    expect(
      previewParams(s, 'price_pro_year', { product: 'pro', interval: 'year' }, now)
        .subscription_details?.billing_cycle_anchor,
    ).toEqual({ type: 'now' });
  });
});

describe('cancelling and resuming', () => {
  it('a cancelled subscription remembers its change only if it still makes sense', () => {
    const remembering = (value: string, current = 'pro_month') =>
      rememberedChangeOf(
        readManaged(
          stripeSubscription({
            customer: 'cus_1',
            price: price(current),
            metadata: { [RESUME_CHANGE_KEY]: value },
          }),
        ),
      );
    expect(remembering('plus_month')).toEqual({ product: 'plus', interval: 'month' });
    expect(remembering('')).toBeNull();
    expect(remembering('pro_month')).toBeNull();
    expect(remembering('tier2_month')).toBeNull();
    expect(remembering('overture')).toBeNull();
    expect(remembering('something')).toBeNull();
    expect(remembering('tier1_year', 'tier2_year')).toEqual({ product: 'tier1', interval: 'year' });
  });
});

describe('what Stripe says when it can’t', () => {
  const reasonOf = (e: ApiError) => (e.details as { reason?: string } | undefined)?.reason;

  it('a declined charge changed nothing: 409 paymentFailed', () => {
    const declined = stripeRefusal(
      new Stripe.errors.StripeCardError({
        type: 'card_error',
        code: 'card_declined',
        message: 'Your card was declined.',
        statusCode: 402,
      }),
    );
    expect(declined.code).toBe(ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED);
    expect(declined.status).toBe(409);
    expect(reasonOf(declined)).toBe('paymentFailed');
    // An authentication the person isn't there to give: 402 too.
    const authentication = stripeRefusal(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'This payment requires additional user action.',
        statusCode: 402,
      }),
    );
    expect(reasonOf(authentication)).toBe('paymentFailed');
  });

  it('another refusal is a 409 that names Stripe; Stripe down, a 502; ours pass through', () => {
    const refused = stripeRefusal(
      new Stripe.errors.StripeInvalidRequestError({
        type: 'invalid_request_error',
        message: 'No such subscription.',
        statusCode: 400,
      }),
    );
    expect(refused.code).toBe(ErrorCode.BILLING_PROVIDER_ERROR);
    expect(refused.status).toBe(409);
    const down = stripeRefusal(
      new Stripe.errors.StripeAPIError({ type: 'api_error', message: 'oops', statusCode: 500 }),
    );
    expect(down.status).toBe(502);
    expect(stripeRefusal(new Error('network')).status).toBe(502);
    const ours = new ApiError(ErrorCode.UNKNOWN_SUBSCRIPTION, 404);
    expect(stripeRefusal(ours)).toBe(ours);
  });
});

describe('the portal', () => {
  it('the card, the invoices and the address; no plan changes, no cancelling', () => {
    const params = portalConfigurationParams('https://app.klang.gg');
    expect(params.features).toEqual({
      customer_update: { enabled: true, allowed_updates: ['address', 'name'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: false },
      subscription_update: { enabled: false },
      subscription_pause: { enabled: false },
    });
    expect(params.default_return_url).toBe('https://app.klang.gg/settings/subscription');
    expect(params.business_profile?.privacy_policy_url).toBe('https://app.klang.gg/legal/privacy');
    expect(params.business_profile?.terms_of_service_url).toBe('https://app.klang.gg/legal/terms');
    expect(params.metadata).toEqual({ klang: 'portal' });
    expect(settingsUrl('https://app.klang.gg')).toBe('https://app.klang.gg/settings/subscription');
    expect(portalLocale('pt-BR')).toBe('pt-BR');
    expect(portalLocale('ru')).toBe('ru');
  });
});

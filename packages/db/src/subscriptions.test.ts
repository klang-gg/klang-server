import { describe, expect, it } from 'vitest';

import {
  toMySubscription,
  pendingChangeOf,
  isGrantActive,
  grantValidUntil,
} from './subscriptions.js';

import type { schema } from './index.js';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-10-09T12:00:00Z');

type Subscription = typeof schema.subscriptions.$inferSelect;
type Grant = typeof schema.planGrants.$inferSelect;

function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: 1n,
    userId: 2n,
    provider: 'stripe',
    providerSubscriptionId: 'sub_1',
    providerCustomerId: 'cus_1',
    plan: 'plus',
    boostedGuildId: null,
    status: 'active',
    currentPeriodEnd: new Date(now + 20 * DAY),
    cancelAtPeriodEnd: false,
    pastDueSince: null,
    refundedAt: null,
    amount: 499,
    currency: 'usd',
    recurringInterval: 'month',
    pendingProduct: null,
    pendingInterval: null,
    pendingAppliesAt: null,
    createdAt: new Date(now - DAY),
    updatedAt: new Date(now - DAY),
    ...overrides,
  };
}

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: 3n,
    userId: 2n,
    guildId: null,
    plan: 'pro',
    tier: null,
    reason: 'Compensación',
    expiresAt: new Date(now + 10 * DAY),
    createdBy: 9n,
    endedAt: null,
    endedBy: null,
    createdAt: new Date(now - DAY),
    ...overrides,
  };
}

describe('plans given by the staff', () => {
  it('are valid until their date, forever without one, and not at all if removed', () => {
    expect(grantValidUntil(grant(), now)).toBe(now + 10 * DAY);
    expect(grantValidUntil(grant({ expiresAt: null }), now)).toBe(Number.POSITIVE_INFINITY);
    expect(isGrantActive(grant({ expiresAt: new Date(now - 1) }), now)).toBe(false);
    expect(isGrantActive(grant({ endedAt: new Date(now - DAY) }), now)).toBe(false);
  });

  it('without a subscription, the gift is the plan and nothing is bought', () => {
    const mine = toMySubscription(null, grant(), now);
    expect(mine?.plan).toBe('pro');
    expect(mine?.purchased).toBeNull();
    expect(mine?.status).toBe('expired');
    expect(mine?.gift).toEqual({ plan: 'pro', until: new Date(now + 10 * DAY).toISOString() });
  });

  it('the best of the paid and the gifted wins', () => {
    expect(toMySubscription(subscription(), grant(), now)?.plan).toBe('pro');
    expect(
      toMySubscription(subscription({ plan: 'pro' }), grant({ plan: 'plus' }), now)?.plan,
    ).toBe('pro');
    // The paid one is still described as is, even if the plan comes from the gift.
    const mine = toMySubscription(subscription(), grant(), now);
    expect(mine?.purchased).toBe('plus');
    expect(mine?.status).toBe('active');
  });

  it('an expired gift does not count; with nothing else, there is no subscription', () => {
    expect(toMySubscription(null, grant({ expiresAt: new Date(now - 1) }), now)).toBeNull();
    const paid = toMySubscription(
      subscription({ status: 'expired' }),
      grant({ endedAt: new Date(now - 1) }),
      now,
    );
    expect(paid?.plan).toBe('free');
    expect(paid?.gift).toBeNull();
  });
});

describe('the Overture Pass', () => {
  it('gives Pro with nothing else, and nothing bought', () => {
    const mine = toMySubscription(null, null, now, 42);
    expect(mine?.plan).toBe('pro');
    expect(mine?.overture).toBe(42);
    expect(mine?.purchased).toBeNull();
  });

  it('beats a paid or gifted Plus, which are still described as is', () => {
    const mine = toMySubscription(subscription(), grant({ plan: 'plus' }), now, 7);
    expect(mine?.plan).toBe('pro');
    expect(mine?.purchased).toBe('plus');
    expect(mine?.gift?.plan).toBe('plus');
  });

  it('without a pass nothing changes', () => {
    expect(toMySubscription(null, null, now)).toBeNull();
    expect(toMySubscription(subscription(), null, now)?.overture).toBeNull();
  });
});

describe('change scheduled for renewal', () => {
  const pending = {
    plan: 'pro' as const,
    pendingProduct: 'plus' as const,
    pendingInterval: 'year' as const,
    pendingAppliesAt: new Date(now + 20 * DAY),
  };

  it('is shown while the subscription is going to renew, without changing today plan', () => {
    const mine = toMySubscription(subscription(pending), null, now);
    expect(mine?.plan).toBe('pro');
    expect(mine?.pendingChange).toEqual({
      product: 'plus',
      interval: 'year',
      since: new Date(now + 20 * DAY).toISOString(),
    });
  });

  it('not if it is canceled, ended or refunded: it will not renew', () => {
    expect(pendingChangeOf(subscription({ ...pending, status: 'canceled' }))).toBeNull();
    expect(pendingChangeOf(subscription({ ...pending, status: 'expired' }))).toBeNull();
    expect(pendingChangeOf(subscription({ ...pending, refundedAt: new Date(now) }))).toBeNull();
    expect(pendingChangeOf(subscription())).toBeNull();
  });
});

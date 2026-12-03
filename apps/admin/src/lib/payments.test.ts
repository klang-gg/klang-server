import { describe, expect, it } from 'vitest';

import { canActOn, centsOf, isRefundable, knownPaymentStatus, paymentTone } from './payments.js';

describe('billing in the panel (0.0.29)', () => {
  it('acts only on a Stripe subscription still alive: Polar’s are history', () => {
    const alive = { provider: 'stripe', status: 'active', refundedAt: null } as const;
    expect(canActOn(alive)).toBe(true);
    expect(canActOn({ ...alive, status: 'past_due' })).toBe(true);
    expect(canActOn({ ...alive, provider: 'polar' })).toBe(false);
    expect(canActOn({ ...alive, status: 'expired' })).toBe(false);
    expect(canActOn({ ...alive, refundedAt: '2026-11-28T00:00:00.000Z' })).toBe(false);
  });

  it('reads the amount however it’s written, in cents', () => {
    expect(centsOf('4,99')).toBe(499);
    expect(centsOf('4.99')).toBe(499);
    expect(centsOf('4,99 €')).toBe(499);
    expect(centsOf('US$ 12')).toBe(1200);
    expect(centsOf('0.5')).toBe(50);
    expect(centsOf('')).toBeNaN();
    expect(centsOf('4,9,9')).toBeNaN();
    expect(centsOf('4.999')).toBeNaN();
  });

  it('refunds from one cent up to what’s left, never more', () => {
    const payment = { refundable: 349 };
    expect(isRefundable(349, payment)).toBe(true);
    expect(isRefundable(1, payment)).toBe(true);
    expect(isRefundable(350, payment)).toBe(false);
    expect(isRefundable(0, payment)).toBe(false);
    expect(isRefundable(Number.NaN, payment)).toBe(false);
    expect(isRefundable(1, { refundable: 0 })).toBe(false);
  });

  it('names the statuses it knows and colours them', () => {
    expect(knownPaymentStatus('partially_refunded')).toBe('partially_refunded');
    expect(knownPaymentStatus('requires_action')).toBeNull();
    expect(paymentTone('paid')).toBe('good');
    expect(paymentTone('refunded')).toBe('warning');
    expect(paymentTone('disputed')).toBe('bad');
    expect(paymentTone('pending')).toBe('neutral');
  });
});

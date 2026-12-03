import { describe, expect, it } from 'vitest';

import {
  discountedCharge,
  paymentDiscountOf,
  proratedOff,
  type CouponTerms,
  type DiscountedLine,
} from './stripe-discounts.js';

/**
 * The discount math of the staff panel (Klang 0.0.31, docs/06): the MRR by what's charged, and
 * the code's line on a payment whose discount Stripe put inside the prorated lines. The figures
 * of the prorated lines are the ones Stripe's test mode returned (an upgrade from Plus, 4.99, to
 * Pro, 9.99, at the start of the period).
 */
const MONTH = 30 * 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 1);

const percent = (
  percentOff: number,
  duration: CouponTerms['duration'] = 'forever',
): CouponTerms => ({
  percentOff,
  amountOff: null,
  currency: null,
  duration,
});
const amount = (
  amountOff: number,
  currency: string,
  duration: CouponTerms['duration'] = 'forever',
  currencyOptions?: Record<string, number>,
): CouponTerms => ({
  percentOff: null,
  amountOff,
  currency,
  duration,
  ...(currencyOptions === undefined ? {} : { currencyOptions }),
});

describe('the MRR by what is charged', () => {
  it('a percentage for ever takes its share off every period', () => {
    expect(
      discountedCharge(499, 'eur', {
        periodStart: START,
        discounts: [{ coupon: percent(20), end: null }],
      }),
    ).toBe(399);
  });

  it('a code for 3 months counts in the periods it covers and not after', () => {
    const end = START + 3 * MONTH;
    const withCode = (periodStart: number) =>
      discountedCharge(499, 'eur', {
        periodStart,
        discounts: [{ coupon: percent(20, 'repeating'), end }],
      });
    expect(withCode(START)).toBe(399);
    expect(withCode(START + 2 * MONTH)).toBe(399);
    // The fourth period starts when the code ends: list price.
    expect(withCode(end)).toBe(499);
    expect(withCode(START + 4 * MONTH)).toBe(499);
  });

  it('a yearly plan paid within the code’s months is discounted the whole year', () => {
    expect(
      discountedCharge(4990, 'usd', {
        periodStart: START,
        discounts: [{ coupon: percent(50, 'repeating'), end: START + 3 * MONTH }],
      }),
    ).toBe(2495);
  });

  it('a once code is a one-off: not recurring revenue', () => {
    expect(
      discountedCharge(999, 'eur', {
        periodStart: START,
        discounts: [{ coupon: percent(50, 'once'), end: null }],
      }),
    ).toBe(999);
  });

  it('an amount off, in the subscription’s currency or its option; never below 0', () => {
    const at = (coupon: CouponTerms, currency = 'eur', price = 499) =>
      discountedCharge(price, currency, {
        periodStart: START,
        discounts: [{ coupon, end: null }],
      });
    expect(at(amount(100, 'eur'))).toBe(399);
    // A euro code on a dollar subscription takes off its dollar option, or nothing.
    expect(at(amount(100, 'eur', 'forever', { usd: 150 }), 'usd')).toBe(349);
    expect(at(amount(100, 'eur'), 'usd')).toBe(499);
    expect(at(amount(1000, 'eur'))).toBe(0);
  });

  it('several discounts, one after the other', () => {
    expect(
      discountedCharge(1000, 'eur', {
        periodStart: START,
        discounts: [
          { coupon: percent(10), end: null },
          { coupon: amount(100, 'eur'), end: null },
        ],
      }),
    ).toBe(800);
  });
});

describe('the discount of a payment', () => {
  const line = (
    lineAmount: number,
    unitAmount: number | null,
    discountAmounts = [{ discount: 'di_1', amount: 0 }],
    proration = true,
  ): DiscountedLine => ({ amount: lineAmount, proration, discountAmounts, unitAmount });

  it('what Stripe states, as before (0.0.30)', () => {
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 250 }],
        lines: [line(249, 499, [{ discount: 'di_1', amount: 250 }], false)],
        coupons: new Map([['di_1', percent(50)]]),
        codes: ['HALF'],
      }),
    ).toEqual({ amount: 250, codes: ['HALF'], prorated: false });
  });

  it('an upgrade with a 20 % code: Stripe says 0, the lines say 1.00', () => {
    // Seen in test mode: total 400 (list difference 500), total_discount_amounts 0.
    const discount = paymentDiscountOf({
      currency: 'eur',
      totals: [{ discount: 'di_1', amount: 0 }],
      lines: [line(-399, 499), line(799, 999)],
      coupons: new Map([['di_1', percent(20, 'repeating')]]),
      codes: ['SPRING'],
    });
    expect(discount).toEqual({ amount: 100, codes: ['SPRING'], prorated: true });
  });

  it('half price for ever: 2.50 off the upgrade', () => {
    // Seen in test mode: −249 and 499, charged 250 (list difference 500).
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 0 }],
        lines: [line(-249, 499), line(499, 999)],
        coupons: new Map([['di_1', percent(50)]]),
        codes: ['HALF'],
      })?.amount,
    ).toBe(250);
  });

  it('an amount off on both lines cancels out: nothing to show', () => {
    // Seen in test mode with 1.00 off: −399 and 899, charged 500, as without the code.
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 0 }],
        lines: [line(-399, 499), line(899, 999)],
        coupons: new Map([['di_1', amount(100, 'eur', 'repeating')]]),
        codes: ['EURO'],
      }),
    ).toBeNull();
  });

  it('a change of interval: the new period states it, the credit for the old one had it inside', () => {
    // Seen in test mode: −399 (prorated, 20 % inside) and 9990 with 1998 off: charged 7593.
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 1998 }],
        lines: [line(-399, 499), line(9990, 9990, [{ discount: 'di_1', amount: 1998 }], false)],
        coupons: new Map([['di_1', percent(20, 'repeating')]]),
        codes: ['SPRING'],
      }),
    ).toEqual({ amount: 1898, codes: ['SPRING'], prorated: true });
  });

  it('a line the code doesn’t apply to lists no discount, and counts nothing', () => {
    // A code only for Plus: the Pro line has no entry (seen in test mode).
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 0 }],
        lines: [line(-399, 499), line(999, 999, [])],
        coupons: new Map([['di_1', percent(20)]]),
        codes: [],
      }),
    ).toBeNull();
  });

  it('without the coupon (not expanded) the prorated part is unknown: only what Stripe states', () => {
    expect(
      paymentDiscountOf({
        currency: 'eur',
        totals: [{ discount: 'di_1', amount: 0 }],
        lines: [line(-399, 499), line(799, 999)],
        coupons: new Map(),
        codes: ['SPRING'],
      }),
    ).toBeNull();
  });

  it('a prorated line: a percentage needs no price, an amount does; 100 % says nothing', () => {
    expect(proratedOff(line(799, null), percent(20), 'eur')).toBe(200);
    expect(proratedOff(line(899, 999), amount(100, 'eur'), 'eur')).toBe(100);
    expect(proratedOff(line(899, null), amount(100, 'eur'), 'eur')).toBe(0);
    expect(proratedOff(line(0, 999), percent(100), 'eur')).toBe(0);
  });
});

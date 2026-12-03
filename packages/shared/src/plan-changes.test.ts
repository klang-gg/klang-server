import { describe, expect, it } from 'vitest';

import {
  approximateCharge,
  decidePlanChange,
  renewalAfterChange,
  type PlanChangeDecision,
  type BillingTerm,
} from './plan-changes.js';

const plus: BillingTerm = { product: 'plus', interval: 'month' };
const plusYearly: BillingTerm = { product: 'plus', interval: 'year' };
const pro: BillingTerm = { product: 'pro', interval: 'month' };
const proYearly: BillingTerm = { product: 'pro', interval: 'year' };
const tier1: BillingTerm = { product: 'tier1', interval: 'month' };
const tier2: BillingTerm = { product: 'tier2', interval: 'month' };

describe('decidePlanChange', () => {
  it('upgrading is now, monthly or switching to yearly', () => {
    expect(decidePlanChange(plus, pro).kind).toBe('now');
    expect(decidePlanChange(plus, proYearly).kind).toBe('now');
    expect(decidePlanChange(plusYearly, proYearly).kind).toBe('now');
    expect(decidePlanChange(tier1, tier2).kind).toBe('now');
  });

  it('switching to yearly is now; to monthly, on renewal', () => {
    expect(decidePlanChange(plus, plusYearly).kind).toBe('now');
    expect(decidePlanChange(plusYearly, plus).kind).toBe('atRenewal');
  });

  it('downgrading waits for the renewal, whatever the interval', () => {
    expect(decidePlanChange(pro, plus).kind).toBe('atRenewal');
    expect(decidePlanChange(pro, plusYearly).kind).toBe('atRenewal');
    expect(decidePlanChange(proYearly, plus).kind).toBe('atRenewal');
    expect(decidePlanChange(tier2, tier1).kind).toBe('atRenewal');
  });

  it('does not upgrade and shorten at once, nor change family', () => {
    expect(decidePlanChange(plusYearly, pro)).toEqual({
      kind: 'notPossible',
      reason: 'upgradeAndShorten',
    } satisfies PlanChangeDecision);
    expect(decidePlanChange(plus, tier1)).toEqual({
      kind: 'notPossible',
      reason: 'otherFamily',
    } satisfies PlanChangeDecision);
    expect(decidePlanChange(tier2, pro)).toEqual({
      kind: 'notPossible',
      reason: 'otherFamily',
    } satisfies PlanChangeDecision);
  });

  it('the same is equal', () => {
    expect(decidePlanChange(pro, pro).kind).toBe('same');
  });
});

describe('approximateCharge', () => {
  const now = Date.parse('2026-10-17T20:21:21Z');
  const endInAMonth = '2026-11-17T20:21:21Z';

  it('like Polar in the sandbox: on the same day, the whole difference', () => {
    // Plus → Pro monthly: 9.99 − 4.99. Pro monthly → yearly: 99.90 − 9.99.
    expect(approximateCharge(plus, pro, endInAMonth, now)).toBe(500);
    expect(approximateCharge(pro, proYearly, endInAMonth, now)).toBe(8991);
  });

  it('halfway through the period, the part that is left', () => {
    const halfway = Date.parse('2026-11-01T20:21:21Z');
    const charge = approximateCharge(plus, pro, endInAMonth, halfway);
    expect(charge).toBeGreaterThan(230);
    expect(charge).toBeLessThan(270);
    // To yearly: the whole year minus half a month of Pro.
    const yearly = approximateCharge(pro, proYearly, endInAMonth, halfway);
    expect(yearly).toBeGreaterThan(9990 - 999 / 2 - 30);
    expect(yearly).toBeLessThan(9990 - 999 / 2 + 30);
  });

  it('never negative', () => {
    expect(approximateCharge(pro, plus, endInAMonth, now)).toBe(0);
  });
});

describe('renewalAfterChange', () => {
  it('stays the same without changing the interval; to yearly, a year from today', () => {
    const now = Date.parse('2026-10-17T12:00:00Z');
    expect(renewalAfterChange(plus, pro, '2026-11-01T00:00:00Z', now)).toBe('2026-11-01T00:00:00Z');
    expect(renewalAfterChange(plus, plusYearly, '2026-11-01T00:00:00Z', now)).toBe(
      '2027-10-17T12:00:00.000Z',
    );
  });
});

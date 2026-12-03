import { describe, expect, it } from 'vitest';

import {
  canShowSalesFigures,
  overturePhase,
  counterMode,
  formatOvertureNumber,
  canBuyInPhase,
} from './overture-rules.js';

const dates = {
  presale: '2026-11-01T17:00:00Z',
  publicSale: '2026-11-08T17:00:00Z',
  closesAt: '2026-12-31T23:00:00Z',
};

describe('the Overture Pass', () => {
  it('the number, always with three digits', () => {
    expect(formatOvertureNumber(7)).toBe('#007');
    expect(formatOvertureNumber(42)).toBe('#042');
    expect(formatOvertureNumber(500)).toBe('#500');
  });

  it('the phases, and closed on selling out or on its date, whichever comes first', () => {
    expect(overturePhase({ presale: null, publicSale: null, closesAt: null }, 0)).toBe('no-dates');
    expect(overturePhase(dates, 0, Date.parse('2026-10-20T00:00:00Z'))).toBe('before');
    expect(overturePhase(dates, 0, Date.parse('2026-11-02T00:00:00Z'))).toBe('presale');
    expect(overturePhase(dates, 0, Date.parse('2026-11-10T00:00:00Z'))).toBe('public');
    expect(overturePhase(dates, 500, Date.parse('2026-11-10T00:00:00Z'))).toBe('closed');
    expect(overturePhase(dates, 10, Date.parse('2027-01-01T00:00:00Z'))).toBe('closed');
  });

  it('in presale, only the accounts from before', () => {
    expect(canBuyInPhase('presale', '2026-10-01T00:00:00Z', dates)).toBe(true);
    expect(canBuyInPhase('presale', '2026-11-05T00:00:00Z', dates)).toBe(false);
    expect(canBuyInPhase('public', '2026-11-05T00:00:00Z', dates)).toBe(true);
    expect(canBuyInPhase('closed', '2026-10-01T00:00:00Z', dates)).toBe(false);
  });

  it('the counter: up to the half the claimed ones, from there the ones left', () => {
    expect(counterMode(249)).toBe('claimed');
    expect(counterMode(250)).toBe('left');
  });

  it('no sales figure until more than 15 are sold', () => {
    expect(canShowSalesFigures(0)).toBe(false);
    expect(canShowSalesFigures(15)).toBe(false);
    expect(canShowSalesFigures(16)).toBe(true);
  });
});

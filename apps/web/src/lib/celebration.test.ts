import { beforeEach, describe, expect, it } from 'vitest';

import {
  CELEBRATION_WINDOW_MS,
  expectCelebration,
  onPurchaseArrived,
  cancelCelebration,
  onPaymentCompleted,
  useCelebration,
} from './celebration.js';

const active = () => useCelebration.getState().active;

describe('celebrating a purchase', () => {
  beforeEach(() => {
    useCelebration.setState({ active: null, count: 0, pending: null });
  });

  it('celebrates when what was bought arrives, after paying', () => {
    expectCelebration({ kind: 'plan' }, false, 0);
    onPaymentCompleted(1_000);
    expect(active()).toBeNull();
    onPurchaseArrived({ kind: 'subscription' }, 2_000);
    expect(active()).toBe('plan');
    expect(useCelebration.getState().pending).toBeNull();
  });

  it('if the webhook beats the "paid", it celebrates when the checkout closes, not before', () => {
    expectCelebration({ kind: 'pass' }, false, 0);
    onPurchaseArrived({ kind: 'subscription' }, 1_000);
    expect(active()).toBeNull();
    onPaymentCompleted(2_000);
    expect(active()).toBe('pass');
  });

  it('a redeemed code is already paid: it celebrates when the plan arrives', () => {
    expectCelebration({ kind: 'plan' }, true, 0);
    onPurchaseArrived({ kind: 'subscription' }, 500);
    expect(active()).toBe('plan');
  });

  it('what arrives without being expected is not celebrated', () => {
    onPurchaseArrived({ kind: 'subscription' }, 0);
    onPurchaseArrived({ kind: 'server', guildId: '1', tier: 1 }, 0);
    expect(active()).toBeNull();
  });

  it('closing the checkout without paying forgets it', () => {
    expectCelebration({ kind: 'plan' }, false, 0);
    cancelCelebration();
    onPaymentCompleted(1_000);
    onPurchaseArrived({ kind: 'subscription' }, 1_000);
    expect(active()).toBeNull();
  });

  it('after the window, it is no longer celebrated', () => {
    expectCelebration({ kind: 'plan' }, true, 0);
    onPurchaseArrived({ kind: 'subscription' }, CELEBRATION_WINDOW_MS + 1);
    expect(active()).toBeNull();
  });

  it('a server tier: only that server’s, and with a tier', () => {
    expectCelebration({ kind: 'server', guildId: '7' }, true, 0);
    onPurchaseArrived({ kind: 'subscription' }, 100);
    onPurchaseArrived({ kind: 'server', guildId: '8', tier: 2 }, 100);
    onPurchaseArrived({ kind: 'server', guildId: '7', tier: 0 }, 100);
    expect(active()).toBeNull();
    onPurchaseArrived({ kind: 'server', guildId: '7', tier: 1 }, 200);
    expect(active()).toBe('plan');
  });
});

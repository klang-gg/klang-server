/**
 * Celebrating a purchase (docs/08, purchase celebration): the effect shows when what was
 * bought arrives in this tab, not when the checkout closes nor on reload.
 *
 * - When the checkout opens (or a code is redeemed) we note what is expected: a plan, the
 *   pass or a server's tier.
 * - What was bought arrives through the gateway (`SUBSCRIPTION_UPDATE`, `GUILD_TIER_UPDATE`).
 *   Stripe's webhook can beat the form's "paid": if it arrives first, it's kept and celebrated
 *   when the checkout closes, since otherwise it would show underneath the payment dialog.
 * - What arrives without being expected (another tab, another device, the staff from the
 *   panel) is not celebrated, nor what arrives after a few minutes.
 */
import { create } from 'zustand';

export type Celebration = 'plan' | 'pass';

export type ExpectedPurchase =
  | { readonly kind: 'plan' }
  | { readonly kind: 'pass' }
  | { readonly kind: 'server'; readonly guildId: string };

interface Pending {
  readonly what: ExpectedPurchase;
  /** The payment has completed (or there was no payment: a code). */
  readonly paid: boolean;
  /** What was bought has already arrived through the gateway, before the "paid". */
  readonly arrived: boolean;
  readonly until: number;
}

/** The longest the webhook takes to arrive: after this, it's no longer celebrated. */
export const CELEBRATION_WINDOW_MS = 5 * 60 * 1000;

interface CelebrationState {
  readonly active: Celebration | null;
  /** Counts the celebrations: two in a row are two effects, not one. */
  readonly count: number;
  readonly pending: Pending | null;
}

export const useCelebration = create<CelebrationState>(() => ({
  active: null,
  count: 0,
  pending: null,
}));

function activate(celebration: Celebration): void {
  useCelebration.setState((s) => ({ active: celebration, count: s.count + 1, pending: null }));
}

function celebrationFor(what: ExpectedPurchase): Celebration {
  return what.kind === 'pass' ? 'pass' : 'plan';
}

/** When the checkout opens: this is expected. With `paid`, it's already paid (a redeemed code). */
export function expectCelebration(what: ExpectedPurchase, paid = false, now = Date.now()): void {
  useCelebration.setState({
    pending: { what, paid, arrived: false, until: now + CELEBRATION_WINDOW_MS },
  });
}

/** The checkout closed without paying, or the code wasn't valid. */
export function cancelCelebration(): void {
  useCelebration.setState({ pending: null });
}

function current(now: number): Pending | null {
  const { pending } = useCelebration.getState();
  if (pending && pending.until < now) {
    useCelebration.setState({ pending: null });
    return null;
  }
  return pending;
}

/** Stripe's form says "paid": if what was bought had already arrived, it's celebrated. */
export function onPaymentCompleted(now = Date.now()): void {
  const pending = current(now);
  if (!pending) return;
  if (pending.arrived) {
    activate(celebrationFor(pending.what));
    return;
  }
  useCelebration.setState({ pending: { ...pending, paid: true } });
}

/**
 * Something has arrived through the gateway. `subscription`: your plan (a plan, a code or the
 * pass, which brings Pro); `server`: the tier of one, with the tier it has now.
 */
export function onPurchaseArrived(
  what:
    | { readonly kind: 'subscription' }
    | { readonly kind: 'server'; readonly guildId: string; readonly tier: number },
  now = Date.now(),
): void {
  const pending = current(now);
  if (!pending) return;
  const expected =
    what.kind === 'subscription'
      ? pending.what.kind !== 'server'
      : pending.what.kind === 'server' && pending.what.guildId === what.guildId && what.tier > 0;
  if (!expected) return;
  if (!pending.paid) {
    useCelebration.setState({ pending: { ...pending, arrived: true } });
    return;
  }
  activate(celebrationFor(pending.what));
}

export function endCelebration(): void {
  useCelebration.setState({ active: null });
}

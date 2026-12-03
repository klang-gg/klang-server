/**
 * The Overture Pass rules that need nothing else (docs/06, Overture Pass): the seats,
 * the price, the phases and the counter. Separate from `overture.ts` and without Zod, so
 * the landing page's browser can use them without loading the whole package
 * (`@klang/shared/overture-rules`); `overture.ts` re-exports them, so the rest keeps
 * importing them from `@klang/shared`.
 */

/** The seats that will ever exist: from #001 to #500. */
export const OVERTURE_TOTAL_SEATS = 500;

/** The price, in cents of `CURRENCY`: US$249, once. */
export const OVERTURE_PRICE = 24_900;

/** From how many sold the counter goes from "N of 500 claimed" to "Only N left". */
export const OVERTURE_HALF_SEATS = OVERTURE_TOTAL_SEATS / 2;

/** "#042": always with three digits. */
export function formatOvertureNumber(num: number): string {
  return `#${String(num).padStart(3, '0')}`;
}

/**
 * The dates that rule, from the API's config (`OVERTURE_*`). Without all three, the pass
 * doesn't exist anywhere yet (`no-dates`).
 */
export interface OvertureDates {
  /** Since when the accounts that already existed can buy. */
  readonly presale: string | null;
  /** Since when anyone can buy. */
  readonly publicSale: string | null;
  /** When it closes for good, if the 500 haven't sold out before. */
  readonly closesAt: string | null;
}

export const OVERTURE_PHASES = ['no-dates', 'before', 'presale', 'public', 'closed'] as const;
export type OverturePhase = (typeof OVERTURE_PHASES)[number];

/** Why it closed: the 500 sold out, or the closing date arrived. */
export type OvertureClosedBy = 'sold-out' | 'date';

/**
 * Which phase it's in, given what's been sold (revoked ones count: their numbers don't come
 * back). Closed on reaching 500 or the closing date, whichever comes first, and for good.
 */
export function overturePhase(dates: OvertureDates, sold: number, now = Date.now()): OverturePhase {
  if (dates.presale === null || dates.publicSale === null || dates.closesAt === null) {
    return 'no-dates';
  }
  if (sold >= OVERTURE_TOTAL_SEATS || now >= Date.parse(dates.closesAt)) {
    return 'closed';
  }
  if (now >= Date.parse(dates.publicSale)) return 'public';
  if (now >= Date.parse(dates.presale)) return 'presale';
  return 'before';
}

/** Whether it's on sale now (to someone: in presale, only to the earlier accounts). */
export function isOvertureOnSale(phase: OverturePhase): boolean {
  return phase === 'presale' || phase === 'public';
}

/**
 * In presale, the accounts created before it starts can buy; in the public sale, anyone
 * (registered: the API checks that).
 */
export function canBuyInPhase(
  phase: OverturePhase,
  accountCreatedAt: string,
  dates: OvertureDates,
): boolean {
  if (phase === 'public') return true;
  if (phase !== 'presale' || dates.presale === null) return false;
  return Date.parse(accountCreatedAt) < Date.parse(dates.presale);
}

/**
 * How it's counted: "N of 500 claimed" up to the half, "Only N left" from the half on.
 * Always with the real data (docs/06: no made-up figures).
 */
export function counterMode(sold: number): 'claimed' | 'left' {
  return sold >= OVERTURE_HALF_SEATS ? 'left' : 'claimed';
}

/**
 * Until more than these have sold, no sales figure is shown: neither the counter, nor the
 * ones left, nor the number you'd get (October 2026). A "3 of 500" at the
 * start does more harm than good. Yours, if you have one, yes: it's yours.
 */
export const SOLD_BEFORE_SHOWING_FIGURES = 15;

/** Whether the sales figures can be shown yet (counter, the ones left, the next one). */
export function canShowSalesFigures(sold: number): boolean {
  return sold > SOLD_BEFORE_SHOWING_FIGURES;
}

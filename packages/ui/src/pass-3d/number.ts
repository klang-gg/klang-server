/**
 * The number the 3D pass carries (docs/11, the 3D pass). Three cases:
 *
 * - **Yours** ("#042"), if the viewer has the pass.
 * - **The next free one** ("#144", dimmed), if it's on sale and they don't have it: sold
 *   plus one. The app also estimates it with open payments; the public data doesn't count
 *   them, and that's enough.
 * - **None**, closed or without data.
 *
 * It's an input: the scene paints what it's given and the test page forces each case.
 */
import {
  OVERTURE_TOTAL_SEATS,
  canShowSalesFigures,
  isOvertureOnSale,
  type OverturePhase,
} from '@klang/shared/overture-rules';

export type PassNumber = { kind: 'own'; number: number } | { kind: 'next'; number: number } | null;

/**
 * The viewer's number, if they have the pass.
 *
 * [PENDING] The landing has no session: the API only lets it read `GET /api/v1/overture`,
 * without credentials (docs/09, landing CORS). Knowing the viewer's number needs a
 * route with credentials for the landing's origin, which is a product decision still open. Meanwhile,
 * there's never an own number.
 */
export function ownNumber(): number | null {
  return null;
}

/** The number from the public state: your own if there is one; if on sale, the next free one. */
export function passNumber(
  phase: OverturePhase | null,
  sold: number | null,
  own: number | null = ownNumber(),
): PassNumber {
  if (own !== null) return { kind: 'own', number: own };
  if (phase === null || sold === null || !isOvertureOnSale(phase)) return null;
  // No sales figures until more than 15 have been sold: not even the number you'd get.
  if (!canShowSalesFigures(sold)) return null;
  const next = sold + 1;
  return next > OVERTURE_TOTAL_SEATS ? null : { kind: 'next', number: next };
}

/** What the build and client/overture.ts leave on the pass's box (`data-pass-phase`, …). */
export function numberFromBox(box: HTMLElement): PassNumber {
  const phase = (box.dataset['passPhase'] ?? null) as OverturePhase | null;
  const raw = box.dataset['passSold'];
  const sold = raw === undefined || raw === '' ? null : Number(raw);
  return passNumber(phase, sold !== null && Number.isInteger(sold) ? sold : null);
}

export function sameNumber(a: PassNumber, b: PassNumber): boolean {
  return a?.kind === b?.kind && a?.number === b?.number;
}

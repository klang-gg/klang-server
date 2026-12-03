/**
 * The Overture Pass (docs/06, Overture Pass; docs/02): the one-off founder plan. Shared
 * by the API (selling, numbering, revoking), the web (buying it and the owner's things), the
 * panel and the landing page (counter and phases), so the rules of the phases and the
 * counter live here and nowhere else. The ones that don't need Zod (seats, price, phases and
 * counter) live in `overture-rules.ts` and are exported from here too.
 */
import { z } from 'zod';

import { BETA_ALPHABET } from './beta.js';
import { OVERTURE_PHASES, OVERTURE_TOTAL_SEATS } from './overture-rules.js';
import { snowflakeSchema } from './user.js';

export * from './overture-rules.js';

/** The lifetime Tier 1 can be moved to another server once every so many days. */
export const DAYS_BETWEEN_SERVER_CHANGES = 30;

/** The gift codes each pass comes with: one month of Plus each. */
export const GIFT_CODES_PER_PASS = 3;
export const GIFT_CODE_LENGTH = 10;
export const GIFT_CODE_ALPHABET = BETA_ALPHABET;

/** What someone types, as it's stored: upper case and without spaces or dashes. */
export function normalizeGiftCode(text: string): string {
  return text.toUpperCase().replace(/[\s-]/g, '');
}

/** Whether it has the shape of a gift code (not whether it exists). */
export function looksLikeGiftCode(text: string): boolean {
  const code = normalizeGiftCode(text);
  return code.length === GIFT_CODE_LENGTH && /^[2-9A-HJKMNP-Z]+$/.test(code);
}

/** "7K9QXM2HPA" → "7K9QX-M2HPA", for showing it. */
export function formatGiftCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** A founder on the web's page: only if they've turned it on. */
export const founderSchema = z.object({
  number: z.int().min(1).max(OVERTURE_TOTAL_SEATS),
  name: z.string(),
});
export type Founder = z.infer<typeof founderSchema>;

/** GET /api/v1/overture: public, without a session (the landing page and the app). */
export const overtureStatusSchema = z.object({
  phase: z.enum(OVERTURE_PHASES),
  /** Why it's closed: sold out or the date arrived. null if it isn't. */
  closedBy: z.enum(['sold-out', 'date']).nullable(),
  dates: z.object({
    presale: z.string().nullable(),
    publicSale: z.string().nullable(),
    closesAt: z.string().nullable(),
  }),
  total: z.int(),
  /** The numbers already handed out, revoked ones included: they don't go back on sale. */
  sold: z.int(),
  left: z.int(),
  /** In cents of `moneda`. */
  price: z.int(),
  currency: z.string(),
  founders: z.array(founderSchema),
});
export type OvertureStatus = z.infer<typeof overtureStatusSchema>;

/** A gift code, as the pass owner sees it. */
export const giftCodeSchema = z.object({
  code: z.string(),
  /** Who redeemed it, if anyone. */
  redeemedBy: z.object({ id: snowflakeSchema, name: z.string() }).nullable(),
  redeemedAt: z.string().nullable(),
});
export type GiftCode = z.infer<typeof giftCodeSchema>;

/** Your pass, if you have a live one. */
export const myPassSchema = z.object({
  number: z.int(),
  purchasedAt: z.string(),
  showBadge: z.boolean(),
  showInFounders: z.boolean(),
  /** The server with the lifetime Tier 1 and since when. */
  server: z
    .object({ guildId: snowflakeSchema, name: z.string().nullable(), since: z.string() })
    .nullable(),
  /** Since when it can be changed again; null if it already can. */
  nextChangeAt: z.string().nullable(),
  codes: z.array(giftCodeSchema),
  /** The private Overture server: whether it's configured and whether you're already in. */
  privateServer: z.object({ available: z.boolean(), joined: z.boolean() }),
});
export type MyPass = z.infer<typeof myPassSchema>;

/**
 * GET /api/v1/overture/me. `puedeComprar` already accounts for the phase, the account
 * (registered and, in presale, from before) and that you don't already have one. `siguiente`
 * is the number you'd get if you paid now: the final one is given when the payment completes.
 */
export const myOvertureSchema = z.object({
  canBuy: z.boolean(),
  nextNumber: z.int().nullable(),
  pass: myPassSchema.nullable(),
});
export type MyOverture = z.infer<typeof myOvertureSchema>;

/**
 * POST /api/v1/overture/checkout's body: nothing. The colours an older 0.0.29 web sent
 * (`appearance`) are dropped, as any other unknown key: the payment's look is the web's alone.
 */
export const passCheckoutSchema = z.object({});
export type PassCheckout = z.infer<typeof passCheckoutSchema>;

/**
 * POST /api/v1/overture/checkout (0.0.29): the Checkout session's secret, as with the plans
 * (`CheckoutStarted`), and the number you'd get if you paid now.
 */
export interface PassCheckoutStarted {
  readonly clientSecret: string;
  readonly sessionId: string;
  readonly nextNumber: number;
}

/** PATCH /api/v1/overture/me */
export const updateMyPassSchema = z
  .object({ showBadge: z.boolean(), showInFounders: z.boolean() })
  .partial()
  .refine((e) => e.showBadge !== undefined || e.showInFounders !== undefined, {
    message: 'Nothing to change.',
  });
export type UpdateMyPass = z.infer<typeof updateMyPassSchema>;

/** PUT /api/v1/overture/me/server: the lifetime Tier 1 server, or none. */
export const choosePassServerSchema = z.object({ guildId: snowflakeSchema.nullable() });

/** POST /api/v1/gift-codes/redeem */
export const redeemGiftCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .max(32)
    .transform(normalizeGiftCode)
    .refine(looksLikeGiftCode, { message: 'That isn’t a gift code.' }),
});

/** A pass, as the staff panel sees it. */
export interface AdminPass {
  readonly number: number;
  readonly user: { readonly id: string; readonly username: string } | null;
  readonly purchasedAt: string;
  readonly status: 'active' | 'revoked';
  readonly revokedAt: string | null;
  readonly reason: 'refund' | 'staff' | 'account_deleted' | null;
  readonly providerPaymentId: string;
  readonly amount: number;
  readonly currency: string;
  readonly serverId: string | null;
}

/** GET /api/admin/v1/overture: the phases and the counter, with a page of passes. */
export interface AdminOverture {
  readonly status: OvertureStatus;
  /** The live ones (sold minus revoked). */
  readonly active: number;
  readonly revoked: number;
  /** Payments in progress with a seat held right now. */
  readonly reservations: number;
  readonly items: readonly AdminPass[];
  readonly next: string | null;
}

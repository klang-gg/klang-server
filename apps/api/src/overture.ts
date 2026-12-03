/**
 * The Overture Pass (docs/06, Overture Pass; docs/02): selling it, numbering it, revoking
 * it and what its owner can do (badge, founders, lifetime Tier 1, gift codes and the
 * private server).
 *
 * The rules that can't be broken:
 * - **The number is given when the payment is confirmed** (Stripe's
 *   `checkout.session.completed` paid), never when the checkout opens, and in the same transaction that advances the counter
 *   (`overture_counter`): never more than 500.
 * - **Numbers aren't reused:** a refund revokes the pass and its number is retired.
 * - **The counter is the real one:** what's sold comes from the database, no made-up
 *   figures.
 *
 * When a checkout opens, a slot is held for a few minutes (`RESERVAS`, in Valkey): that way
 * no more checkouts are opened than slots remain. If even so someone pays without a slot (a
 * hold that expired and another person who got there first), the payment is refunded in full
 * automatically.
 */
import { randomInt } from 'node:crypto';

import {
  and,
  asc,
  eq,
  mySubscriptionRow,
  gt,
  isNull,
  overturePassOf,
  planOf,
  schema,
  serverFor,
  sql,
  hasBenefits,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  GIFT_CODE_ALPHABET,
  GIFT_CODES_PER_PASS,
  DAYS_BETWEEN_SERVER_CHANGES,
  ErrorCode,
  GIFT_CODE_LENGTH,
  CURRENCY,
  OVERTURE_PRICE,
  OVERTURE_TOTAL_SEATS,
  isOvertureTheme,
  overturePhase,
  generate,
  formatOvertureNumber,
  isOvertureOnSale,
  canBuyInPhase,
  type UpdateMyPass,
  type OvertureStatus,
  type OvertureDates,
  type MyOverture,
  type MyPass,
  type PassCheckoutStarted,
  type Server,
} from '@klang/shared';

import { isBanned } from './bans.js';
import {
  announceSubscription,
  registeredAccount,
  recomputeTier,
  assertMemberOfServer,
  billingUnavailable,
} from './billing.js';
import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { invalidatePermissions, publishToGuild, publishToUser } from './gateway.js';
import { localeOf } from './locale.js';
import { logger } from './logger.js';
import { invalidateOnlineCount } from './online-count.js';
import { announceProfile } from './profile.js';
import { assertCanJoin, watchJoins } from './raid-protection.js';
import { cancelAndRefundRemainder, refundPaymentInFull } from './refunds.js';
import { toUserSettings } from './serializers.js';
import { assertRoomForAnotherServer, kickMember, memberOf } from './servers.js';
import { countJoin, countLeave } from './stats/count.js';
import { createStripeCheckout, type CheckoutInput } from './stripe-checkout.js';
import { OVERTURE_LOOKUP_KEY, billingAvailable } from './stripe.js';
import { valkey } from './valkey.js';
import { removeFromVoice } from './voice.js';
import { sendWelcome } from './welcome.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The configuration's dates (`OVERTURE_*`): without the three, the pass doesn't exist. */
export function overtureDates(): OvertureDates {
  return {
    presale: env.OVERTURE_PRESALE_FROM ?? null,
    publicSale: env.OVERTURE_PUBLIC_FROM ?? null,
    closesAt: env.OVERTURE_CLOSES_AT ?? null,
  };
}

/** The numbers already handed out, revoked ones included: `next_number - 1`. */
export async function soldCount(): Promise<number> {
  const [row] = await db
    .select({ next: schema.overtureCounter.nextNumber })
    .from(schema.overtureCounter)
    .where(eq(schema.overtureCounter.id, 1))
    .limit(1);
  return (row?.next ?? 1) - 1;
}

// --- Slots held while paying ------------------------------------------------------------

/**
 * Who has an open checkout and until when: `userId → expires (ms)`. One per account: a
 * second checkout only moves its expiry.
 */
const HOLDS = 'overture:holds';
/**
 * How long a slot is held: what it takes someone to pay. It was 30 minutes, and with ~500
 * accounts opening checkouts the pass looked sold out (docs/09, the 0.0.22 review): now 15,
 * the checkout bucket per IP (`overtureCheckoutIp`) and an expired checkout releases it
 * (`releaseExpiredCheckout`). Whoever pays later still gets a number if there are any left (`assignPass`).
 */
const HOLD_MS = 15 * 60 * 1000;
/**
 * How long Stripe's Checkout session accepts the payment: 30 minutes is the least Stripe
 * allows (a minute more, for the clocks), so it outlives the hold. Whoever pays between the two
 * still gets a number if any are left; if not, the payment is refunded (`assignPass`).
 */
const CHECKOUT_LIFETIME_MS = 31 * 60 * 1000;

/** The checkouts open right now, not counting `except`'s (whose slot isn't taken away). */
async function liveHolds(except?: bigint): Promise<number> {
  const now = Date.now();
  await valkey.zremrangebyscore(HOLDS, '-inf', now);
  const holders = new Set(await valkey.zrange(HOLDS, 0, -1));
  if (except !== undefined) holders.delete(except.toString());
  return holders.size;
}

async function hold(userId: bigint): Promise<void> {
  const until = Date.now() + HOLD_MS;
  await valkey.zadd(HOLDS, until, userId.toString());
}

async function releaseHold(userId: bigint): Promise<void> {
  await valkey.zrem(HOLDS, userId.toString());
}

/**
 * A Stripe pass Checkout that expired without paying (`checkout.session.expired`): its slot is
 * released right away instead of waiting for the hold to expire.
 */
export async function releaseExpiredCheckout(session: {
  readonly metadata: Readonly<Record<string, string>>;
}): Promise<void> {
  if (session.metadata['product'] !== 'overture') return;
  const userText = session.metadata['userId'];
  if (userText === undefined || !/^\d{1,20}$/.test(userText)) return;
  await releaseHold(BigInt(userText));
}

// --- The public bits: phases, counter and founders --------------------------------------

/**
 * The landing asks for it on every visit and every minute: a few seconds in memory are
 * enough so it doesn't reach the database more than once per instance and window. What
 * changes it (a sale, a refund, someone leaving or joining the founders) drops it
 * (`forget`).
 */
const STATUS_TTL_MS = 10_000;
let cachedStatus: { status: OvertureStatus; until: number } | null = null;

function forgetStatus(): void {
  cachedStatus = null;
}

/** GET /api/v1/overture: the phase, what's left and the founders who want to show up. */
export async function overtureStatus(now = Date.now()): Promise<OvertureStatus> {
  if (cachedStatus && cachedStatus.until > now) return cachedStatus.status;

  const dates = overtureDates();
  const [howMany, founders] = await Promise.all([
    soldCount(),
    db
      .select({
        number: schema.overturePasses.number,
        name: schema.users.displayName,
        username: schema.users.username,
      })
      .from(schema.overturePasses)
      .innerJoin(schema.users, eq(schema.users.id, schema.overturePasses.userId))
      .where(
        and(
          eq(schema.overturePasses.status, 'active'),
          eq(schema.overturePasses.showOnFounders, true),
        ),
      )
      .orderBy(asc(schema.overturePasses.number))
      .limit(OVERTURE_TOTAL_SEATS),
  ]);
  const phase = overturePhase(dates, howMany, now);
  const status: OvertureStatus = {
    phase: phase,
    closedBy: phase !== 'closed' ? null : howMany >= OVERTURE_TOTAL_SEATS ? 'sold-out' : 'date',
    dates: dates,
    total: OVERTURE_TOTAL_SEATS,
    sold: howMany,
    left: Math.max(0, OVERTURE_TOTAL_SEATS - howMany),
    price: OVERTURE_PRICE,
    currency: CURRENCY,
    founders: founders.map((f) => ({ number: f.number, name: f.name || f.username })),
  };
  cachedStatus = { status, until: now + STATUS_TTL_MS };
  return status;
}

// --- Yours ------------------------------------------------------------------------------

type PassRow = typeof schema.overturePasses.$inferSelect;

async function livePassOf(userId: bigint): Promise<PassRow | null> {
  const [pass] = await db
    .select()
    .from(schema.overturePasses)
    .where(
      and(eq(schema.overturePasses.userId, userId), eq(schema.overturePasses.status, 'active')),
    )
    .limit(1);
  return pass ?? null;
}

async function requirePass(userId: bigint): Promise<PassRow> {
  const pass = await livePassOf(userId);
  if (!pass) throw new ApiError(ErrorCode.UNKNOWN_OVERTURE_PASS, 404);
  return pass;
}

/** The private Overture server, if it's configured and exists. */
async function privateServer(): Promise<bigint | null> {
  if (env.OVERTURE_SERVER_ID === undefined) return null;
  const id = BigInt(env.OVERTURE_SERVER_ID);
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, id))
    .limit(1);
  return guild?.type === 'server' ? id : null;
}

async function isInside(guildId: bigint, userId: bigint): Promise<boolean> {
  const [member] = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  return member !== undefined;
}

/** From when the Tier 1 server can be changed again, or null if it already can. */
function nextChange(pass: PassRow, now = Date.now()): Date | null {
  if (pass.boostedAt === null) return null;
  const from = pass.boostedAt.getTime() + DAYS_BETWEEN_SERVER_CHANGES * DAY_MS;
  return from > now ? new Date(from) : null;
}

async function myPass(pass: PassRow, userId: bigint): Promise<MyPass> {
  const [codes, guild, privateGuild] = await Promise.all([
    db
      .select({
        code: schema.giftCodes.code,
        redeemedAt: schema.giftCodes.redeemedAt,
        redeemerId: schema.users.id,
        redeemerName: schema.users.displayName,
        redeemerUsername: schema.users.username,
      })
      .from(schema.giftCodes)
      .leftJoin(schema.users, eq(schema.users.id, schema.giftCodes.redeemedBy))
      .where(
        and(eq(schema.giftCodes.overtureNumber, pass.number), isNull(schema.giftCodes.voidedAt)),
      )
      .orderBy(asc(schema.giftCodes.createdAt), asc(schema.giftCodes.code))
      .limit(GIFT_CODES_PER_PASS),
    pass.boostedGuildId === null
      ? null
      : db
          .select({ name: schema.guilds.name })
          .from(schema.guilds)
          .where(eq(schema.guilds.id, pass.boostedGuildId))
          .limit(1)
          .then(([g]) => g ?? null),
    privateServer(),
  ]);
  return {
    number: pass.number,
    purchasedAt: pass.purchasedAt.toISOString(),
    showBadge: pass.showBadge,
    showInFounders: pass.showOnFounders,
    server:
      pass.boostedGuildId === null
        ? null
        : {
            guildId: pass.boostedGuildId.toString(),
            name: guild?.name ?? null,
            since: (pass.boostedAt ?? pass.purchasedAt).toISOString(),
          },
    nextChangeAt: nextChange(pass)?.toISOString() ?? null,
    codes: codes.map((c) => ({
      code: c.code,
      redeemedBy:
        c.redeemerId === null
          ? null
          : { id: c.redeemerId.toString(), name: c.redeemerName ?? c.redeemerUsername ?? '' },
      redeemedAt: c.redeemedAt?.toISOString() ?? null,
    })),
    privateServer: {
      available: privateGuild !== null,
      joined: privateGuild !== null && (await isInside(privateGuild, userId)),
    },
  };
}

/**
 * Whether this account can buy now (without checking whether slots remain): the phase,
 * that it's registered, in presale that it's from before, and that it doesn't already have
 * one.
 */
async function canBuy(
  userId: bigint,
  status: OvertureStatus,
): Promise<{ readonly allowed: boolean; readonly reason: ErrorCode | null }> {
  if (!isOvertureOnSale(status.phase)) {
    return { allowed: false, reason: ErrorCode.OVERTURE_NOT_AVAILABLE };
  }
  const [account] = await db
    .select({ isAnonymous: schema.users.isAnonymous, createdAt: schema.users.createdAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!account) return { allowed: false, reason: ErrorCode.UNKNOWN_USER };
  if (account.isAnonymous) return { allowed: false, reason: ErrorCode.ACCOUNT_NOT_CLAIMED };
  if (!canBuyInPhase(status.phase, account.createdAt.toISOString(), status.dates)) {
    return { allowed: false, reason: ErrorCode.OVERTURE_NOT_AVAILABLE };
  }
  if ((await overturePassOf(db, userId)) !== null) {
    return { allowed: false, reason: ErrorCode.OVERTURE_ALREADY_OWNED };
  }
  return { allowed: true, reason: null };
}

/** GET /api/v1/overture/me */
export async function myOverture(userId: bigint): Promise<MyOverture> {
  const pass = await livePassOf(userId);
  if (pass) return { canBuy: false, nextNumber: null, pass: await myPass(pass, userId) };

  const status = await overtureStatus();
  const { allowed } = await canBuy(userId, status);
  if (!allowed || !billingAvailable) return { canBuy: false, nextNumber: null, pass: null };
  const taken = status.sold + (await liveHolds(userId));
  if (taken >= OVERTURE_TOTAL_SEATS) {
    return { canBuy: false, nextNumber: null, pass: null };
  }
  return { canBuy: true, nextNumber: taken + 1, pass: null };
}

/**
 * POST /api/v1/overture/checkout: Stripe's Checkout (a one-time payment), with a slot held
 * meanwhile. `nextNumber` is the number you'd get; the real one is given when the payment is
 * confirmed.
 */
export async function createPassCheckout(
  userId: bigint,
  acceptLanguage: string | null = null,
  /** The currency's country, as for the plans (stripe-checkout.ts). */
  options: Pick<CheckoutInput, 'country'> = {},
): Promise<PassCheckoutStarted> {
  if (!billingAvailable) billingUnavailable();
  const user = await registeredAccount(userId);
  const status = await overtureStatus();
  const { allowed, reason } = await canBuy(userId, status);
  if (!allowed) {
    const httpStatus = reason === ErrorCode.OVERTURE_ALREADY_OWNED ? 409 : 403;
    throw new ApiError(reason ?? ErrorCode.OVERTURE_NOT_AVAILABLE, httpStatus);
  }
  // The real counter, without the cache: right here is where it can't go stale.
  const taken = (await soldCount()) + (await liveHolds(userId));
  if (taken >= OVERTURE_TOTAL_SEATS) throw new ApiError(ErrorCode.OVERTURE_SOLD_OUT, 409);
  await hold(userId);

  const done = new URL('/subscription', env.WEB_ORIGIN);
  done.searchParams.set('overture', '1');
  try {
    const checkout = await createStripeCheckout({
      userId,
      email: user.email,
      lookupKey: OVERTURE_LOOKUP_KEY,
      mode: 'payment',
      metadata: { userId: userId.toString(), product: 'overture' },
      returnUrl: done,
      language: await localeOf(userId, acceptLanguage),
      expiresAt: new Date(Date.now() + CHECKOUT_LIFETIME_MS),
      ...options,
    });
    return { ...checkout, nextNumber: taken + 1 };
  } catch (error) {
    // Without a checkout there's nothing to hold the slot for.
    await releaseHold(userId);
    throw error;
  }
}

// --- The webhook: giving the number, or revoking it ------------------------------------

/**
 * A confirmed payment for the pass: Stripe's PaymentIntent (`pi_…`, from a paid
 * `checkout.session.completed`). `id` is what makes it idempotent
 * (`overture_passes.provider_payment_id`) and what's refunded.
 */
export interface PassPayment {
  readonly provider: 'stripe';
  readonly id: string;
  readonly customerId: string;
  /** `userId` as the payment carries it (its metadata). */
  readonly userId: string | null;
  /** What was charged without taxes, in cents. */
  readonly amount: number;
  /** Lower case: `eur`, `usd`. */
  readonly currency: string;
}

function randomCode(): string {
  let code = '';
  for (let i = 0; i < GIFT_CODE_LENGTH; i++) {
    code += GIFT_CODE_ALPHABET.charAt(randomInt(GIFT_CODE_ALPHABET.length));
  }
  return code;
}

/** Refunds a whole payment, for what was paid without being able to give it (no slot, or repeated). */
async function refundInFull(
  payment: PassPayment,
  reason: string,
  stripeReason?: 'duplicate',
): Promise<void> {
  try {
    await refundPaymentInFull(payment.id, reason, 'overture-automatic', stripeReason);
    logger.warn({ payment: payment.id, reason }, 'overture: payment refunded in full');
  } catch (error) {
    // It must be visible: someone paid and has no pass. The staff refunds it from the panel.
    logger.error({ err: error, payment: payment.id, reason }, 'overture: could not refund');
    throw error;
  }
}

/**
 * What's left to use of a Plus or Pro that was being paid when buying the pass: it's
 * cancelled now in Stripe (the pass gives Pro from this moment) and the unused part of the
 * period is refunded, from each payment of the period (docs/06). One paid through Polar (before
 * 0.0.29) is history: Polar isn't called any more, and only our copy ends.
 */
async function cancelWhatTheyPaid(userId: bigint): Promise<bigint | null> {
  const row = await mySubscriptionRow(db, userId);
  if (!row || !hasBenefits(row) || row.status === 'expired') return null;
  const includedTier = row.plan === 'pro' ? row.boostedGuildId : null;
  try {
    const comment = 'Unused time, replaced by an Overture Pass.';
    if (row.provider === 'stripe') {
      await cancelAndRefundRemainder(row.providerSubscriptionId, comment, 'overture-proration');
    }
  } catch (error) {
    // The pass is already given: this doesn't undo it. The staff must see it and fix it by hand.
    logger.error(
      { err: error, userId: userId.toString(), subscription: row.providerSubscriptionId },
      'overture: could not cancel or refund the previous subscription',
    );
  }
  // The local copy, now, without waiting for the provider's webhook (which may be late or never
  // arrive): the previous Pro can't keep counting alongside the pass, nor its Tier 1 next
  // to the pass's.
  await db
    .update(schema.subscriptions)
    .set({ status: 'expired', boostedGuildId: null })
    .where(eq(schema.subscriptions.id, row.id));
  return includedTier;
}

/**
 * A confirmed payment of the pass: the number, the codes and everything else. Idempotent per
 * payment (`provider_payment_id` is unique): a retried webhook doesn't give another number.
 */
export async function assignPass(payment: PassPayment): Promise<void> {
  const userText = payment.userId;
  if (userText === null || !/^\d{1,20}$/.test(userText)) {
    logger.warn({ payment: payment.id }, 'overture: payment without a Klang user');
    return;
  }
  const userId = BigInt(userText);

  const [already] = await db
    .select({ number: schema.overturePasses.number })
    .from(schema.overturePasses)
    .where(eq(schema.overturePasses.providerPaymentId, payment.id))
    .limit(1);
  if (already) return;

  const [account] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!account) {
    await refundInFull(payment, 'The account no longer exists.');
    return;
  }
  // Two payments at once from the same person: the second is refunded.
  if ((await overturePassOf(db, userId)) !== null) {
    await refundInFull(payment, 'This account already has an Overture Pass.', 'duplicate');
    await releaseHold(userId);
    return;
  }

  const number = await db.transaction(async (tx) => {
    // The lock: the counter's row. Two payments at once get ordered here, and without a slot
    // it returns nothing. If anything below fails, this is undone too: no gaps.
    const [slot] = await tx
      .update(schema.overtureCounter)
      .set({ nextNumber: sql`${schema.overtureCounter.nextNumber} + 1` })
      .where(
        and(
          eq(schema.overtureCounter.id, 1),
          sql`${schema.overtureCounter.nextNumber} <= ${OVERTURE_TOTAL_SEATS}`,
        ),
      )
      .returning({ number: sql<number>`${schema.overtureCounter.nextNumber} - 1` });
    if (!slot) return null;
    const passNumber = slot.number;
    await tx.insert(schema.overturePasses).values({
      number: passNumber,
      userId,
      provider: payment.provider,
      providerPaymentId: payment.id,
      providerCustomerId: payment.customerId,
      amount: payment.amount,
      currency: payment.currency,
    });
    const codes = new Set<string>();
    while (codes.size < GIFT_CODES_PER_PASS) codes.add(randomCode());
    // A clash with another pass's code (31^10 combinations) would make the whole
    // transaction fail, and the webhook is retried: another draw comes out.
    await tx
      .insert(schema.giftCodes)
      .values([...codes].map((code) => ({ code, overtureNumber: passNumber })));
    await tx
      .update(schema.users)
      .set({ overtureBadge: passNumber })
      .where(eq(schema.users.id, userId));
    return passNumber;
  });
  await releaseHold(userId);
  forgetStatus();

  if (number === null) {
    await refundInFull(payment, 'All 500 Overture passes are gone.');
    return;
  }
  logger.info({ userId: userId.toString(), number }, 'overture: pass given');

  // What they were paying: it's cancelled and the unused part refunded. If their Pro had
  // the Tier 1 in a server, the pass inherits it (without counting as a change: they can
  // move it whenever they want).
  const inherited = await cancelWhatTheyPaid(userId);
  if (inherited !== null) {
    await db
      .update(schema.overturePasses)
      .set({ boostedGuildId: inherited })
      .where(eq(schema.overturePasses.number, number));
    await recomputeTier(inherited);
  }

  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (row) await announceProfile(row);
  await announceSubscription(userId);
}

/**
 * Revokes a pass for good (docs/02): no badge, no Tier 1, none of the unredeemed codes, out
 * of the private server and without its themes. The number doesn't come back.
 */
export async function revokePass(
  number: number,
  reason: 'refund' | 'staff' | 'account_deleted',
): Promise<boolean> {
  const [pass] = await db
    .update(schema.overturePasses)
    .set({ status: 'revoked', revokedAt: new Date(), revokedReason: reason })
    .where(
      and(eq(schema.overturePasses.number, number), eq(schema.overturePasses.status, 'active')),
    )
    .returning();
  if (!pass) return false;
  forgetStatus();

  await db
    .update(schema.giftCodes)
    .set({ voidedAt: new Date() })
    .where(
      and(
        eq(schema.giftCodes.overtureNumber, number),
        isNull(schema.giftCodes.redeemedAt),
        isNull(schema.giftCodes.voidedAt),
      ),
    );
  if (pass.boostedGuildId !== null) await recomputeTier(pass.boostedGuildId);

  const userId = pass.userId;
  if (userId !== null) {
    const [row] = await db
      .update(schema.users)
      .set({ overtureBadge: null })
      .where(eq(schema.users.id, userId))
      .returning();
    if (row && reason !== 'account_deleted') await announceProfile(row);
    await removeOvertureTheme(userId);
    await removeFromPrivateServer(userId);
    await announceSubscription(userId);
  }
  logger.info({ number, reason }, 'overture: pass revoked');
  return true;
}

/**
 * The pass paid with this payment (Stripe's PaymentIntent), revoked for a full
 * refund or a dispute. Whether there was one.
 */
export async function revokePassOfPayment(paymentId: string): Promise<boolean> {
  const [pass] = await db
    .select({ number: schema.overturePasses.number })
    .from(schema.overturePasses)
    .where(eq(schema.overturePasses.providerPaymentId, paymentId))
    .limit(1);
  if (!pass) return false;
  await revokePass(pass.number, 'refund');
  return true;
}

/** When purging an account: their pass is revoked without a refund and the number stays retired. */
export async function revokePassOf(userId: bigint): Promise<void> {
  const number = await overturePassOf(db, userId);
  if (number !== null) await revokePass(number, 'account_deleted');
}

async function removeOvertureTheme(userId: bigint): Promise<void> {
  const [settings] = await db
    .select({ themePreset: schema.userSettings.themePreset })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);
  if (!isOvertureTheme(settings?.themePreset)) return;
  const [row] = await db
    .update(schema.userSettings)
    .set({ themePreset: null })
    .where(eq(schema.userSettings.userId, userId))
    .returning();
  if (row) await publishToUser(userId, GatewayEvent.USER_SETTINGS_UPDATE, toUserSettings(row));
}

// --- What the owner does ----------------------------------------------------------------

/** PATCH /api/v1/overture/me: the badge and the founders page. */
export async function editMyPass(userId: bigint, changes: UpdateMyPass): Promise<MyOverture> {
  const pass = await requirePass(userId);
  await db
    .update(schema.overturePasses)
    .set({
      ...(changes.showBadge === undefined ? {} : { showBadge: changes.showBadge }),
      ...(changes.showInFounders === undefined ? {} : { showOnFounders: changes.showInFounders }),
    })
    .where(eq(schema.overturePasses.number, pass.number));
  if (changes.showInFounders !== undefined) forgetStatus();

  if (changes.showBadge !== undefined && changes.showBadge !== pass.showBadge) {
    const [row] = await db
      .update(schema.users)
      .set({ overtureBadge: changes.showBadge ? pass.number : null })
      .where(eq(schema.users.id, userId))
      .returning();
    if (row) await announceProfile(row);
  }
  // Your other tabs: the pass view is fetched again with this (docs/03).
  await announceSubscription(userId);
  return myOverture(userId);
}

/**
 * PUT /api/v1/overture/me/server: the lifetime Tier 1's server. The first time, whenever
 * you want; afterwards, once every 30 days. Removing it is always possible, but setting it
 * again counts from the last one chosen.
 */
export async function choosePassServer(
  userId: bigint,
  guildId: bigint | null,
): Promise<MyOverture> {
  const pass = await requirePass(userId);
  const previous = pass.boostedGuildId;
  if (previous === guildId) return myOverture(userId);

  if (guildId !== null) {
    await assertMemberOfServer(guildId, userId);
    // A server that already has a tier some other way (someone pays for it, a staff gift,
    // another pass) gains nothing from this one: it isn't chosen. Nobody's stuff is
    // cancelled (docs/06).
    const [guild] = await db
      .select({
        tier: schema.guilds.tier,
        tierExpiresAt: schema.guilds.tierExpiresAt,
        overtureBoosterId: schema.guilds.overtureBoosterId,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    const current =
      guild && guild.tier > 0 && (guild.tierExpiresAt === null || guild.tierExpiresAt > new Date())
        ? guild.tier
        : 0;
    if (current > 0 && guild?.overtureBoosterId !== userId) {
      throw new ApiError(ErrorCode.OVERTURE_SERVER_HAS_TIER, 409, { tier: current });
    }
    const until = nextChange(pass);
    if (until !== null) {
      throw new ApiError(ErrorCode.OVERTURE_SERVER_COOLDOWN, 409, {
        until: until.toISOString(),
      });
    }
  }
  await db
    .update(schema.overturePasses)
    .set({
      boostedGuildId: guildId,
      ...(guildId === null ? {} : { boostedAt: new Date() }),
    })
    .where(eq(schema.overturePasses.number, pass.number));

  if (previous !== null) await recomputeTier(previous);
  if (guildId !== null) await recomputeTier(guildId);
  await announceSubscription(userId);
  return myOverture(userId);
}

/**
 * POST /api/v1/overture/me/server/join: joining the private Overture server. Without an
 * invite that could be passed to someone else: whoever has a live pass gets in, and nobody
 * else.
 */
export async function joinPrivateServer(userId: bigint): Promise<Server> {
  await requirePass(userId);
  const guildId = await privateServer();
  if (guildId === null) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  if (await isBanned(guildId, userId)) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);

  let joined = false;
  if (!(await isInside(guildId, userId))) {
    // With their pass, but with any server's pause and account age (docs/02).
    await assertCanJoin(guildId, userId);
    await assertRoomForAnotherServer(userId);
    const inserted = await db
      .insert(schema.guildMembers)
      .values({ guildId, userId })
      .onConflictDoNothing()
      .returning({ userId: schema.guildMembers.userId });
    joined = inserted.length > 0;
  }
  const view = await serverFor(db, guildId, userId);
  if (!view) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  if (joined) {
    countJoin(guildId);
    await publishToUser(userId, GatewayEvent.GUILD_CREATE, view);
    const member = await memberOf(guildId, userId);
    if (member) await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_ADD, member);
    await invalidateOnlineCount(guildId);
    await sendWelcome(guildId, userId);
    void watchJoins(guildId, userId);
  }
  return view;
}

/** When the pass is revoked: out of the private server (unless they're its owner). */
async function removeFromPrivateServer(userId: bigint): Promise<void> {
  const guildId = await privateServer();
  if (guildId === null || !(await isInside(guildId, userId))) return;
  const [guild] = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.ownerId === userId) return;

  await kickMember(guildId, userId);
  countLeave(guildId);
  await removeFromVoice(guildId.toString(), userId.toString());
  await invalidatePermissions(guildId, userId);
  await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_REMOVE, {
    guildId: guildId.toString(),
    userId: userId.toString(),
  });
  await publishToUser(userId, GatewayEvent.GUILD_DELETE, { id: guildId.toString() });
  await invalidateOnlineCount(guildId);
}

// --- Gift codes -------------------------------------------------------------------------

/** Adds calendar months: January 31 plus one month is the last day of February. */
function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}

/**
 * POST /api/v1/gift-codes/redeem: a month of Plus, for a registered account without Plus
 * or Pro. The code is spent in the same `UPDATE` that checks it hasn't been used.
 */
export async function redeemGiftCode(
  userId: bigint,
  code: string,
): Promise<{ plan: 'plus' | 'pro'; until: string }> {
  await registeredAccount(userId);
  if ((await planOf(db, userId)) !== 'free') {
    throw new ApiError(ErrorCode.GIFT_CODE_NOT_ELIGIBLE, 403);
  }

  const result = await db.transaction(async (tx) => {
    // Two codes at once from the same person: the second waits and is no longer eligible. A
    // 0.0.21 API running while 0.0.22 deploys takes this one too (after its 0.0.20 name, which
    // nobody else takes anymore): no deadlock, and two versions never redeem at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gift:${userId.toString()}`}))`);
    const [live] = await tx
      .select({ id: schema.planGrants.id })
      .from(schema.planGrants)
      .where(
        and(
          eq(schema.planGrants.userId, userId),
          isNull(schema.planGrants.endedAt),
          sql`(${schema.planGrants.expiresAt} is null or ${schema.planGrants.expiresAt} > now())`,
        ),
      )
      .limit(1);
    if (live) throw new ApiError(ErrorCode.GIFT_CODE_NOT_ELIGIBLE, 403);

    const [spent] = await tx
      .update(schema.giftCodes)
      .set({ redeemedBy: userId, redeemedAt: new Date() })
      .where(
        and(
          eq(schema.giftCodes.code, code),
          isNull(schema.giftCodes.redeemedAt),
          isNull(schema.giftCodes.voidedAt),
        ),
      )
      .returning();
    if (!spent) throw new ApiError(ErrorCode.UNKNOWN_GIFT_CODE, 404);

    const until = addMonths(new Date(), spent.months);
    const id = generate();
    await tx.insert(schema.planGrants).values({
      id,
      userId,
      plan: spent.plan,
      reason: `Overture ${formatOvertureNumber(spent.overtureNumber)} gift code`,
      expiresAt: until,
      createdBy: null,
    });
    await tx
      .update(schema.giftCodes)
      .set({ planGrantId: id })
      .where(eq(schema.giftCodes.code, spent.code));
    return { plan: spent.plan, until, number: spent.overtureNumber };
  });

  await announceSubscription(userId);
  // The pass's owner sees their code has been used, and by whom.
  const [owner] = await db
    .select({ userId: schema.overturePasses.userId })
    .from(schema.overturePasses)
    .where(eq(schema.overturePasses.number, result.number))
    .limit(1);
  if (owner?.userId != null) await announceSubscription(owner.userId);
  return { plan: result.plan, until: result.until.toISOString() };
}

// --- The admin panel ---------------------------------------------------------------------

/** The open checkouts with a held slot right now (for the panel). */
export function currentHolds(): Promise<number> {
  return liveHolds();
}

/** A page of passes for the panel, by number (cursor: the last one seen). */
export async function passesForPanel(after: number, limit: number) {
  return db
    .select({ pass: schema.overturePasses, username: schema.users.username })
    .from(schema.overturePasses)
    .leftJoin(schema.users, eq(schema.users.id, schema.overturePasses.userId))
    .where(gt(schema.overturePasses.number, after))
    .orderBy(asc(schema.overturePasses.number))
    .limit(limit);
}

export async function passCounts(): Promise<{ active: number; revoked: number }> {
  const rows = await db
    .select({ status: schema.overturePasses.status, howMany: sql<number>`count(*)::int` })
    .from(schema.overturePasses)
    .groupBy(schema.overturePasses.status)
    .limit(2);
  return {
    active: rows.find((f) => f.status === 'active')?.howMany ?? 0,
    revoked: rows.find((f) => f.status === 'revoked')?.howMany ?? 0,
  };
}

/**
 * Subscription reads shared by the API and the gateway (docs/06): what plan someone has right
 * now and how the web sees it.
 *
 * The "has benefits" rule lives here and nowhere else: it decides the limits, the servers'
 * tier and what's shown. Also the one of when a plan gifted by the staff (`plan_grants`) is
 * valid, which counts the same.
 */
import {
  GRACE_DAYS,
  type PendingChange,
  type MySubscription,
  type IndividualPlan,
} from '@klang/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';

import type { Database } from './client.js';

import { schema } from './index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What matters about billing to decide, common to both tables. */
export interface BillingState {
  readonly status: 'active' | 'past_due' | 'canceled' | 'expired';
  readonly currentPeriodEnd: Date | null;
  readonly pastDueSince: Date | null;
  readonly refundedAt: Date | null;
}

/** Until when the grace of a missed payment lasts, or null if it isn't unpaid. */
export function graceEnd(billing: BillingState): Date | null {
  if (billing.status !== 'past_due') return null;
  const since = billing.pastDueSince ?? new Date();
  return new Date(since.getTime() + GRACE_DAYS * DAY_MS);
}

/**
 * Until when it has benefits: `null` if it has none, `Infinity` if they don't expire on their
 * own (active: Stripe charges the renewal and its webhook says so).
 */
export function benefitsUntil(billing: BillingState, now = Date.now()): number | null {
  if (billing.refundedAt !== null) return null;
  let until: number | null;
  switch (billing.status) {
    case 'active':
      until = Number.POSITIVE_INFINITY;
      break;
    case 'canceled':
      until = billing.currentPeriodEnd?.getTime() ?? null;
      break;
    case 'past_due':
      until = graceEnd(billing)?.getTime() ?? null;
      break;
    case 'expired':
      until = null;
      break;
  }
  return until !== null && until > now ? until : null;
}

export function hasBenefits(billing: BillingState, now = Date.now()): boolean {
  return benefitsUntil(billing, now) !== null;
}

type IndividualRow = typeof schema.subscriptions.$inferSelect;

/**
 * The change scheduled for renewal (docs/06, changing plans), if there is one and the
 * subscription is still alive: a canceled one never renews, so it isn't shown.
 */
export function pendingChangeOf(
  row: Pick<
    IndividualRow,
    'pendingProduct' | 'pendingInterval' | 'pendingAppliesAt' | 'status' | 'refundedAt'
  >,
): PendingChange | null {
  if (row.pendingProduct === null || row.pendingInterval === null) return null;
  if (row.pendingAppliesAt === null) return null;
  if (row.status === 'expired' || row.status === 'canceled' || row.refundedAt !== null) {
    return null;
  }
  return {
    product: row.pendingProduct,
    interval: row.pendingInterval,
    since: row.pendingAppliesAt.toISOString(),
  };
}
type GrantRow = typeof schema.planGrants.$inferSelect;

/**
 * Until when a plan given by the staff is valid (docs/02, `plan_grants`): `null` if it's no
 * longer valid, `Infinity` if it has no end.
 */
export function grantValidUntil(
  grant: Pick<GrantRow, 'endedAt' | 'expiresAt'>,
  now = Date.now(),
): number | null {
  if (grant.endedAt !== null) return null;
  if (grant.expiresAt === null) return Number.POSITIVE_INFINITY;
  const until = grant.expiresAt.getTime();
  return until > now ? until : null;
}

export function isGrantActive(
  grant: Pick<GrantRow, 'endedAt' | 'expiresAt'>,
  now = Date.now(),
): boolean {
  return grantValidUntil(grant, now) !== null;
}

const RANK: Record<IndividualPlan, number> = { free: 0, plus: 1, pro: 2 };

function best(a: IndividualPlan, b: IndividualPlan): IndividualPlan {
  return RANK[b] > RANK[a] ? b : a;
}

/**
 * What the web sees: the plan in effect (the paid one, the gifted one or the Overture Pass,
 * whichever is best), the paid subscription if there is one, the active gift and the pass
 * number. With none of the three, null.
 */
export function toMySubscription(
  row: IndividualRow | null,
  grant: GrantRow | null,
  now = Date.now(),
  /** The number of the live Overture Pass: Pro as long as Klang exists (docs/02). */
  overture: number | null = null,
): MySubscription | null {
  const gift =
    grant?.plan && isGrantActive(grant, now)
      ? { plan: grant.plan, until: grant.expiresAt?.toISOString() ?? null }
      : null;
  if (!row && !gift && overture === null) return null;
  const paid = row && hasBenefits(row, now) ? row.plan : 'free';
  // Only Pro: a higher plan created in the future doesn't come with the pass.
  const plan = best(best(paid, gift?.plan ?? 'free'), overture === null ? 'free' : 'pro');
  if (!row) {
    return {
      plan,
      purchased: null,
      status: 'expired',
      recurringInterval: 'month',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      pastDueUntil: null,
      boostedGuildId: null,
      gift: gift,
      overture,
      pendingChange: null,
    };
  }
  return {
    plan,
    purchased: row.plan,
    status: row.refundedAt === null ? row.status : 'expired',
    recurringInterval: row.recurringInterval,
    currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    pastDueUntil: graceEnd(row)?.toISOString() ?? null,
    boostedGuildId: row.boostedGuildId?.toString() ?? null,
    gift: gift,
    overture,
    pendingChange: pendingChangeOf(row),
  };
}

/**
 * The gifted plan that counts for someone: the best of the ones still in effect and, on an
 * equal plan, the one that lasts longest. Normally there's one at most (docs/02).
 */
export async function activeGrantOf(
  db: Database,
  userId: bigint,
  now = Date.now(),
): Promise<GrantRow | null> {
  const rows = await db
    .select()
    .from(schema.planGrants)
    .where(and(eq(schema.planGrants.userId, userId), isNull(schema.planGrants.endedAt)))
    .limit(20);
  let chosen: GrantRow | null = null;
  for (const row of rows) {
    const until = grantValidUntil(row, now);
    if (until === null || row.plan === null) continue;
    if (!chosen?.plan) {
      chosen = row;
      continue;
    }
    const betterPlan = RANK[row.plan] > RANK[chosen.plan];
    const samePlanLastsLonger =
      row.plan === chosen.plan && until > (grantValidUntil(chosen, now) ?? 0);
    if (betterPlan || samePlanLastsLonger) chosen = row;
  }
  return chosen;
}

/**
 * The individual subscription that counts: the one with benefits and, among several (a change
 * from Plus to Pro leaves two rows), the one with the better plan. With none with benefits,
 * the most recent one, to be able to say "your Plus expired".
 */
export async function mySubscriptionRow(
  db: Database,
  userId: bigint,
  now = Date.now(),
): Promise<IndividualRow | null> {
  const rows = await db
    .select()
    .from(schema.subscriptions)
    .where(eq(schema.subscriptions.userId, userId))
    .orderBy(desc(schema.subscriptions.id))
    .limit(10);
  const live = rows.filter((f) => hasBenefits(f, now));
  const pro = live.find((f) => f.plan === 'pro');
  return pro ?? live[0] ?? rows[0] ?? null;
}

/** Someone's live Overture Pass number, or null (docs/02, Overture Pass). */
export async function overturePassOf(db: Database, userId: bigint): Promise<number | null> {
  const [pass] = await db
    .select({ number: schema.overturePasses.number })
    .from(schema.overturePasses)
    .where(
      and(eq(schema.overturePasses.userId, userId), eq(schema.overturePasses.status, 'active')),
    )
    .limit(1);
  return pass?.number ?? null;
}

export async function getMySubscription(
  db: Database,
  userId: bigint,
  now = Date.now(),
): Promise<MySubscription | null> {
  const [row, grant, overture] = await Promise.all([
    mySubscriptionRow(db, userId, now),
    activeGrantOf(db, userId, now),
    overturePassOf(db, userId),
  ]);
  return toMySubscription(row, grant, now, overture);
}

/**
 * The plan someone's limits are applied with right now: the paid one, the one gifted by the
 * staff or the Overture Pass, whichever is best.
 */
export async function planOf(
  db: Database,
  userId: bigint,
  now = Date.now(),
): Promise<IndividualPlan> {
  return (await getMySubscription(db, userId, now))?.plan ?? 'free';
}

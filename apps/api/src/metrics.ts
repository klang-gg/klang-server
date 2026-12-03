/**
 * The business metrics for the admin panel (docs/06): MRR, cost per active user and voice
 * minutes per server. They're computed on request: they're few rows (subscriptions, a
 * month of `voice_usage`) and the staff looks at them, not every user.
 *
 * The MRR is what's charged (0.0.31): our rows keep the list price, so what discount codes take
 * off is read from Stripe here, with the subscriptions that are charged (one list per status,
 * 100 a page). Only this page asks for it, never a person's path; if Stripe doesn't answer, the
 * MRR goes at list prices and says so.
 */
import {
  count,
  desc,
  eq,
  gte,
  inArray,
  schema,
  sql,
  hasBenefits,
  type BillingState,
} from '@klang/db';
import { UNIT_COSTS, isOurCurrency, type AdminMetrics } from '@klang/shared';

import { db } from './db.js';
import { logger } from './logger.js';
import { stripeApi } from './stripe-api.js';
import { discountedCharge, type SubscriptionDiscounts } from './stripe-discounts.js';
import { billingAvailable } from './stripe.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Subscriptions are read in one go: up to this cap, more than enough for the MVP. */
const SUBSCRIPTION_CAP = 50_000;

function monthly(amount: number, interval: 'month' | 'year'): number {
  return interval === 'year' ? amount / 12 : amount;
}

/**
 * The discounts of the Stripe subscriptions that are charged, by `sub_…`; null if Stripe
 * couldn't be read. Without Stripe set up, or without a Stripe subscription, none (no call).
 */
async function discountsOf(
  rows: readonly { readonly provider: 'polar' | 'stripe' }[],
): Promise<ReadonlyMap<string, SubscriptionDiscounts> | null> {
  if (!billingAvailable || !rows.some((row) => row.provider === 'stripe')) return new Map();
  try {
    return await stripeApi().subscriptionDiscounts();
  } catch (error) {
    logger.warn({ err: error }, 'metrics: could not read the discounts from Stripe');
    return null;
  }
}

export async function computeMetrics(now = Date.now()): Promise<AdminMetrics> {
  const ago30 = new Date(now - 30 * DAY_MS);
  const day30 = ago30.toISOString().slice(0, 10);

  const [individual, guildSubs, active, registered, everyone, voice, attachments, byGuild] =
    await Promise.all([
      db.select().from(schema.subscriptions).limit(SUBSCRIPTION_CAP),
      db.select().from(schema.guildSubscriptions).limit(SUBSCRIPTION_CAP),
      db
        .select({ n: sql<number>`count(distinct ${schema.sessions.userId})::int` })
        .from(schema.sessions)
        .where(gte(schema.sessions.updatedAt, ago30)),
      db.select({ n: count() }).from(schema.users).where(eq(schema.users.isAnonymous, false)),
      db.select({ n: count() }).from(schema.users),
      db
        .select({ s: sql<string>`coalesce(sum(${schema.voiceUsage.participantSeconds}), 0)` })
        .from(schema.voiceUsage)
        .where(gte(schema.voiceUsage.day, day30)),
      db
        .select({ b: sql<string>`coalesce(sum(${schema.attachments.sizeBytes}), 0)` })
        .from(schema.attachments),
      db
        .select({
          guildId: schema.voiceUsage.guildId,
          seconds: sql<string>`sum(${schema.voiceUsage.participantSeconds})`,
        })
        .from(schema.voiceUsage)
        .where(gte(schema.voiceUsage.day, day30))
        .groupBy(schema.voiceUsage.guildId)
        .orderBy(desc(sql`sum(${schema.voiceUsage.participantSeconds})`))
        .limit(20),
    ]);

  // What counts towards MRR is what's going to be charged: active ones and unpaid ones in
  // their grace period. A cancelled one keeps giving perks until the end of the period, but
  // no longer renews.
  const live = <T extends BillingState>(rows: T[]) =>
    rows.filter((f) => hasBenefits(f, now) && (f.status === 'active' || f.status === 'past_due'));
  const individualLive = live(individual);
  const guildSubsLive = live(guildSubs);

  // The MRR, in `CURRENCY`; whatever is in another currency is counted separately, without
  // converting or adding. Each one by what it's charged: its list price less its discounts
  // (0.0.31), and the list price apart, to say how much the codes take off.
  const charged = [...individualLive, ...guildSubsLive];
  const discounts = await discountsOf(charged);
  let monthlyInCurrency = 0;
  let listInCurrency = 0;
  const others = new Map<string, { mrr: number; list: number; subscriptions: number }>();
  for (const f of charged) {
    const own = f.provider === 'stripe' ? discounts?.get(f.providerSubscriptionId) : undefined;
    const amount = own === undefined ? f.amount : discountedCharge(f.amount, f.currency, own);
    if (isOurCurrency(f.currency)) {
      monthlyInCurrency += monthly(amount, f.recurringInterval);
      listInCurrency += monthly(f.amount, f.recurringInterval);
      continue;
    }
    const currency = f.currency.toLowerCase();
    const sum = others.get(currency) ?? { mrr: 0, list: 0, subscriptions: 0 };
    sum.mrr += monthly(amount, f.recurringInterval);
    sum.list += monthly(f.amount, f.recurringInterval);
    sum.subscriptions += 1;
    others.set(currency, sum);
  }
  const mrr = Math.round(monthlyInCurrency);
  const mrrInOtherCurrencies = [...others]
    .map(([currency, s]) => ({
      currency: currency,
      mrr: Math.round(s.mrr),
      subscriptions: s.subscriptions,
      discount: Math.round(s.list) - Math.round(s.mrr),
    }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
  const paying = new Set([
    ...individualLive.map((f) => f.userId.toString()),
    ...guildSubsLive.map((f) => f.subscriberUserId.toString()),
  ]);
  const churn30d = [...individual, ...guildSubs].filter(
    (f) => f.status === 'expired' && f.updatedAt >= ago30,
  ).length;

  const activeUsers30d = active[0]?.n ?? 0;
  const voiceMinutes = Math.round(Number(voice[0]?.s ?? 0) / 60);
  const attachmentBytes = Number(attachments[0]?.b ?? 0);
  const voiceCost = Math.round(voiceMinutes * UNIT_COSTS.livekitPerMinute);
  const storageCost = Math.round((attachmentBytes / 1024 ** 3) * UNIT_COSTS.r2PerGbMonth);
  const totalCost = voiceCost + storageCost;

  const ids = byGuild.map((f) => f.guildId);
  const names =
    ids.length === 0
      ? []
      : await db
          .select({ id: schema.guilds.id, name: schema.guilds.name, tier: schema.guilds.tier })
          .from(schema.guilds)
          .where(inArray(schema.guilds.id, ids))
          .limit(ids.length);
  const byId = new Map(names.map((g) => [g.id, g]));

  return {
    mrr,
    mrrDiscount: Math.round(listInCurrency) - mrr,
    discountsUnavailable: discounts === null,
    mrrInOtherCurrencies: mrrInOtherCurrencies,
    arpu: activeUsers30d === 0 ? 0 : Math.round(mrr / activeUsers30d),
    subscriptions: {
      plus: individualLive.filter((f) => f.plan === 'plus').length,
      pro: individualLive.filter((f) => f.plan === 'pro').length,
      tier1: guildSubsLive.filter((f) => f.tier === 1).length,
      tier2: guildSubsLive.filter((f) => f.tier === 2).length,
      inGrace: [...individualLive, ...guildSubsLive].filter((f) => f.status === 'past_due').length,
      churned30d: churn30d,
    },
    activeUsers30d: activeUsers30d,
    paidConversion: (registered[0]?.n ?? 0) === 0 ? 0 : paying.size / (registered[0]?.n ?? 1),
    signupConversion:
      (everyone[0]?.n ?? 0) === 0 ? 0 : (registered[0]?.n ?? 0) / (everyone[0]?.n ?? 1),
    cost: {
      voiceMinutes: voiceMinutes,
      attachmentBytes: attachmentBytes,
      voice: voiceCost,
      storage: storageCost,
      total: totalCost,
      perActiveUser: activeUsers30d === 0 ? 0 : Math.round(totalCost / activeUsers30d),
    },
    minutesPerServer: byGuild.map((f) => ({
      guildId: f.guildId.toString(),
      name: byId.get(f.guildId)?.name ?? null,
      tier: byId.get(f.guildId)?.tier ?? 0,
      minutes: Math.round(Number(f.seconds) / 60),
    })),
  };
}

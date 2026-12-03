/**
 * Subscriptions (docs/06): buying (with Stripe since 0.0.29), managing and what happens when a
 * webhook arrives (stripe-webhooks.ts). Every change is written to Postgres and then emitted
 * through the gateway (`SUBSCRIPTION_UPDATE`, `GUILD_TIER_UPDATE`): the web sees it without
 * reloading. What was paid through Polar, before 0.0.29, is read-only history (docs/06).
 *
 * The "has perks" rules live in `@klang/db` (the gateway uses them too).
 */
import {
  and,
  benefitsUntil,
  pendingChangeOf,
  grantValidUntil,
  eq,
  mySubscriptionRow,
  isNull,
  lte,
  getMySubscription,
  or,
  overtureOf,
  schema,
  sql,
  type SQL,
  hasBenefits,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  GRACE_DAYS,
  ErrorCode,
  UserFlag,
  isServerProduct,
  generate,
  tierOf,
  type CreateCheckout,
  type Billing,
  type CheckoutStarted,
  type Product,
  type ServerSubscription,
} from '@klang/shared';
import Stripe from 'stripe';

import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { publishToGuild, publishToUser } from './gateway.js';
import { localeOf } from './locale.js';
import { logger } from './logger.js';
import { requireGuildMembership } from './permissions.js';
import { announceProfile } from './profile.js';
import { saleCurrencyFor } from './sale-currency.js';
import { stripeApi } from './stripe-api.js';
import { createStripeCheckout } from './stripe-checkout.js';
import { stripeCustomerIdOf } from './stripe-customers.js';
import {
  ensurePortalConfiguration,
  forgetPortalConfiguration,
  knownPortalConfiguration,
  portalLocale,
  settingsUrl,
} from './stripe-portal.js';
import { billingAvailable, lookupKeyOf, stripe } from './stripe.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function billingUnavailable(): never {
  throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503, {
    billing: 'Billing isn’t set up in this environment.',
  });
}

export async function registeredAccount(userId: bigint) {
  const [user] = await db
    .select({ email: schema.users.email, isAnonymous: schema.users.isAnonymous })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  if (user.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
  return user;
}

/** A real server (not a DM nor a group) you're in. */
export async function assertMemberOfServer(guildId: bigint, userId: bigint): Promise<void> {
  await requireGuildMembership(guildId, userId);
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
}

/** POST /api/v1/billing/checkout: Stripe's Checkout, to embed in Klang (0.0.29, S1). */
export async function createSubscriptionCheckout(
  userId: bigint,
  input: CreateCheckout,
  /** For the checkout's language, if the account follows the device (locale.ts). */
  acceptLanguage: string | null = null,
  /** Where the buyer is, for the currency (sale-currency.ts). */
  country: string | null = null,
): Promise<CheckoutStarted> {
  if (!billingAvailable) billingUnavailable();
  const user = await registeredAccount(userId);
  const guildId = input.guildId === undefined ? null : BigInt(input.guildId);

  if (isServerProduct(input.product)) {
    if (guildId === null) throw new ApiError(ErrorCode.INVALID_BODY, 400);
    await assertMemberOfServer(guildId, userId);
    const yours = await db
      .select()
      .from(schema.guildSubscriptions)
      .where(
        and(
          eq(schema.guildSubscriptions.guildId, guildId),
          eq(schema.guildSubscriptions.subscriberUserId, userId),
        ),
      )
      .limit(20);
    if (yours.some((s) => hasBenefits(s))) {
      throw new ApiError(ErrorCode.ALREADY_SUBSCRIBED, 409);
    }
  } else {
    // What counts is what's paid: with a plan gifted by the staff one can buy (when the
    // gift ends, what's paid goes on).
    const paid = await mySubscriptionRow(db, userId);
    if (paid && hasBenefits(paid)) throw new ApiError(ErrorCode.ALREADY_SUBSCRIBED, 409);
  }

  // If the payment has to leave the page (a bank's), Stripe comes back to `/subscription`,
  // which celebrates it (and in which server, if it was for one).
  const done = new URL('/subscription', env.WEB_ORIGIN);
  if (guildId !== null) done.searchParams.set('server', guildId.toString());
  return createStripeCheckout({
    userId,
    email: user.email,
    lookupKey: lookupKeyOf(input.product, input.interval),
    mode: 'subscription',
    // On the session and on the subscription: the webhook knows whose it is and which server
    // it was for.
    metadata: {
      userId: userId.toString(),
      product: input.product,
      ...(guildId === null ? {} : { guildId: guildId.toString() }),
    },
    returnUrl: done,
    language: await localeOf(userId, acceptLanguage),
    country,
  });
}

/**
 * POST /api/v1/billing/portal: a portal session for the person's Stripe customer, in their
 * language, coming back to Settings › Subscription. 404 if they never went to pay (no customer).
 */
export async function openPortal(
  userId: bigint,
  acceptLanguage: string | null,
): Promise<{ url: string }> {
  if (!billingAvailable) billingUnavailable();
  await registeredAccount(userId);
  const customer = await stripeCustomerIdOf(userId);
  if (customer === null) {
    throw new ApiError(ErrorCode.UNKNOWN_USER, 404, { portal: 'You haven’t bought anything yet.' });
  }
  const remembered = knownPortalConfiguration();
  const [configuration, language] = await Promise.all([
    remembered ?? ensurePortalConfiguration().then((c) => c.id),
    localeOf(userId, acceptLanguage),
  ]);
  const create = (id: string) =>
    stripe().billingPortal.sessions.create({
      customer,
      configuration: id,
      return_url: settingsUrl(),
      locale: portalLocale(language),
    });
  try {
    return { url: (await create(configuration)).url };
  } catch (error) {
    // The remembered configuration was deactivated in the Dashboard: find or create it again.
    if (remembered === null || !(error instanceof Stripe.errors.StripeInvalidRequestError)) {
      throw error;
    }
    forgetPortalConfiguration();
    return { url: (await create((await ensurePortalConfiguration()).id)).url };
  }
}

/** GET /api/v1/billing: yours, for Settings › Subscription. */
export async function billingOf(userId: bigint, country: string | null = null): Promise<Billing> {
  const [subscription, guildSubs, currency] = await Promise.all([
    getMySubscription(db, userId),
    db
      .select({ row: schema.guildSubscriptions, guildName: schema.guilds.name })
      .from(schema.guildSubscriptions)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildSubscriptions.guildId))
      .where(eq(schema.guildSubscriptions.subscriberUserId, userId))
      .orderBy(sql`${schema.guildSubscriptions.id} desc`)
      .limit(50),
    // The currency prices are shown in (0.0.29, S2): the one already paid in, or the country's.
    saleCurrencyFor(userId, country),
  ]);
  const now = Date.now();
  const live = guildSubs.filter(({ row }) => hasBenefits(row, now));
  // Few (one or two per user): one query per server is fine.
  const fromElsewhere = await Promise.all(
    live.map(({ row }) => tierWithout(row.guildId, row.id, now)),
  );
  const guilds: ServerSubscription[] = live
    // Those that no longer give anything aren't shown: it's history, and it's in Stripe's portal.
    .map(({ row, guildName }, i) => ({
      guildId: row.guildId.toString(),
      guildName,
      tier: row.tier === 2 ? 2 : 1,
      status: row.status,
      recurringInterval: row.recurringInterval,
      currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      pastDueUntil:
        row.status === 'past_due'
          ? new Date((row.pastDueSince ?? new Date()).getTime() + GRACE_DAYS * DAY_MS).toISOString()
          : null,
      pendingChange: pendingChangeOf(row),
      tierFromElsewhere: Math.min(2, fromElsewhere[i] ?? 0) as 0 | 1 | 2,
    }));
  return { subscription: subscription, servers: guilds, available: billingAvailable, currency };
}

/** PUT /api/v1/billing/boost: which server the Tier 1 included in Pro goes to. */
export async function applyIncludedTier(userId: bigint, guildId: bigint | null): Promise<void> {
  // From a paid Pro: one gifted by the staff doesn't bring it (docs/02, `plan_grants`).
  const current = await mySubscriptionRow(db, userId);
  if (current?.plan !== 'pro' || !hasBenefits(current)) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      plan: 'The included Tier 1 is for Pro.',
    });
  }
  if (guildId !== null) await assertMemberOfServer(guildId, userId);

  await db
    .update(schema.subscriptions)
    .set({ boostedGuildId: guildId })
    .where(and(eq(schema.subscriptions.userId, userId), eq(schema.subscriptions.plan, 'pro')));

  // The previous one loses it (if nobody else pays for it) and the new one gains it.
  const previous = current.boostedGuildId;
  if (previous !== null && previous !== guildId) await recomputeTier(previous);
  if (guildId !== null) await recomputeTier(guildId);
  await announceSubscription(userId);
}

/** Tells someone their plan (SUBSCRIPTION_UPDATE) and sets or removes their badge. */
export async function announceSubscription(userId: bigint): Promise<void> {
  const subscription = await getMySubscription(db, userId);
  await publishToUser(userId, GatewayEvent.SUBSCRIPTION_UPDATE, { subscription });
  await setBadge(userId, (subscription?.plan ?? 'free') !== 'free');
}

/**
 * The profile's subscriber badge: a bit of `users.flags` (docs/02), set or removed here,
 * which is the only place that knows when the plan changes.
 */
async function setBadge(userId: bigint, on: boolean): Promise<void> {
  const bit = UserFlag.SUBSCRIBER.toString();
  const [changed] = await db
    .update(schema.users)
    .set({
      flags: on
        ? sql`${schema.users.flags} | ${bit}::bigint`
        : sql`${schema.users.flags} & ~${bit}::bigint`,
    })
    .where(
      and(
        eq(schema.users.id, userId),
        on
          ? sql`${schema.users.flags} & ${bit}::bigint = 0`
          : sql`${schema.users.flags} & ${bit}::bigint <> 0`,
      ),
    )
    .returning();
  // Everyone sees the badge: whoever shares something with that user is told.
  if (changed) await announceProfile(changed);
}

/**
 * Everything that gives a server a tier right now, each with until when: its subscriptions
 * (with their id, to be able to leave someone's out), the Tier 1 of the Pros applying it,
 * the lifetime one of the Overture Passes and whatever the staff gave it.
 */
async function tierSources(guildId: bigint, now: number) {
  const [guildSubs, boosts, gifts, passes] = await Promise.all([
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.guildId, guildId))
      .limit(100),
    db
      .select()
      .from(schema.subscriptions)
      .where(
        and(eq(schema.subscriptions.boostedGuildId, guildId), eq(schema.subscriptions.plan, 'pro')),
      )
      .limit(100),
    db
      .select()
      .from(schema.planGrants)
      .where(and(eq(schema.planGrants.guildId, guildId), isNull(schema.planGrants.endedAt)))
      .limit(20),
    // The lowest number is the one shown as who contributes it.
    db
      .select({ number: schema.overturePasses.number, userId: schema.overturePasses.userId })
      .from(schema.overturePasses)
      .where(
        and(
          eq(schema.overturePasses.boostedGuildId, guildId),
          eq(schema.overturePasses.status, 'active'),
        ),
      )
      .orderBy(schema.overturePasses.number)
      .limit(1),
  ]);

  const candidates: { tier: number; until: number; subscription: bigint | null }[] = [];
  for (const s of guildSubs) {
    const until = benefitsUntil(s, now);
    if (until !== null) candidates.push({ tier: s.tier, until, subscription: s.id });
  }
  for (const s of boosts) {
    const until = benefitsUntil(s, now);
    if (until !== null) candidates.push({ tier: 1, until, subscription: null });
  }
  for (const r of gifts) {
    const until = grantValidUntil(r, now);
    if (until !== null && r.tier !== null) {
      candidates.push({ tier: r.tier, until, subscription: null });
    }
  }
  // An Overture Pass: Tier 1 as long as Klang exists, without an end date.
  const pass = passes[0];
  if (pass?.userId != null) {
    candidates.push({ tier: 1, until: Number.POSITIVE_INFINITY, subscription: null });
  }
  return { candidates, pass };
}

/**
 * The tier a server would have without one of its subscriptions: to tell whoever pays for
 * it that downgrading it or paying it adds nothing (docs/06, changing plans).
 */
async function tierWithout(guildId: bigint, subscription: bigint, now: number): Promise<number> {
  const { candidates } = await tierSources(guildId, now);
  return candidates
    .filter((c) => c.subscription !== subscription)
    .reduce((max, c) => Math.max(max, c.tier), 0);
}

/**
 * Recomputes `guilds.tier` from everything that gives it (`tierSources`) and tells the
 * whole server if it changes (docs/02).
 */
export async function recomputeTier(guildId: bigint, now = Date.now()): Promise<void> {
  const { candidates, pass } = await tierSources(guildId, now);
  const overtureBoosterId = pass?.userId ?? null;
  const overtureBoosterNumber = overtureBoosterId === null ? null : (pass?.number ?? null);

  const tier = candidates.reduce((max, c) => Math.max(max, c.tier), 0);
  // The tier lasts as long as the longest-lasting of those giving it; then the sweep
  // recomputes it (another of a lower tier may remain).
  const until = candidates
    .filter((c) => c.tier === tier)
    .reduce((max, c) => Math.max(max, c.until), 0);
  const tierExpiresAt = tier === 0 || !Number.isFinite(until) ? null : new Date(until);

  const [before] = await db
    .select({
      tier: schema.guilds.tier,
      tierExpiresAt: schema.guilds.tierExpiresAt,
      overtureBoosterId: schema.guilds.overtureBoosterId,
      overtureBoosterNumber: schema.guilds.overtureBoosterNumber,
    })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!before) return;
  if (
    before.tier === tier &&
    before.tierExpiresAt?.getTime() === tierExpiresAt?.getTime() &&
    before.overtureBoosterId === overtureBoosterId &&
    before.overtureBoosterNumber === overtureBoosterNumber
  ) {
    return;
  }

  await db
    .update(schema.guilds)
    .set({ tier, tierExpiresAt, overtureBoosterId, overtureBoosterNumber })
    .where(eq(schema.guilds.id, guildId));
  await publishToGuild(guildId, GatewayEvent.GUILD_TIER_UPDATE, {
    guildId: guildId.toString(),
    tier,
    tierExpiresAt: tierExpiresAt?.toISOString() ?? null,
    overture: overtureOf({ overtureBoosterId, overtureBoosterNumber }),
  });
}

/**
 * Whether a subscription has switched families (a plan turned into a tier or the other way
 * round). It can't be done from Klang nor from the portal (the products script turns off
 * "Change plan"); only by hand in the provider's dashboard. It isn't applied: a tier without a
 * server, or a plan paid as a tier, would remain. It's left in the log for the staff to undo it
 * there.
 */
async function familyChanged(subscriptionId: string, isGuildSub: boolean): Promise<boolean> {
  const other = isGuildSub ? schema.subscriptions : schema.guildSubscriptions;
  const [row] = await db
    .select({ id: other.id })
    .from(other)
    .where(eq(other.providerSubscriptionId, subscriptionId))
    .limit(1);
  if (!row) return false;
  logger.error(
    { subscription: subscriptionId },
    'billing: the subscription switched families; not applied (undo it in the provider)',
  );
  return true;
}

/**
 * Our copy of a Stripe subscription, already translated (docs/02): what Stripe's subscriptions
 * (stripe-webhooks.ts) become before they're written.
 */
export interface SubscriptionCopy {
  readonly provider: 'stripe';
  readonly id: string;
  readonly customerId: string | null;
  readonly product: Product;
  /** As Stripe says it: `userId` in the metadata, or the customer's (`billing_customers`). */
  readonly userId: bigint;
  /** A tier's server (its metadata); null for a plan. */
  readonly guildId: bigint | null;
  readonly status: 'active' | 'past_due' | 'canceled' | 'expired';
  /**
   * Since when it's unpaid. With `keepPastDueSince`, one that was already unpaid keeps the date
   * it had (Stripe doesn't say when it started; the 3-day grace counts from the first).
   */
  readonly pastDueSince: Date | null;
  readonly keepPastDueSince?: boolean;
  readonly currentPeriodEnd: Date;
  readonly cancelAtPeriodEnd: boolean;
  readonly amount: number;
  readonly currency: string;
  readonly recurringInterval: 'month' | 'year';
  readonly pendingProduct: Product | null;
  readonly pendingInterval: 'month' | 'year' | null;
  readonly pendingAppliesAt: Date | null;
  /**
   * The version being applied: a copy older than what's stored doesn't overwrite it. Stripe's
   * subscriptions are read again on every event, and their version is when they were read.
   */
  readonly version: Date;
}

/**
 * Creates or updates our copy of a subscription and tells whoever needs to know (the payer's
 * `SUBSCRIPTION_UPDATE` and badge, the server's `GUILD_TIER_UPDATE`). Neither an older version
 * nor anything after a refund overwrites what's stored.
 */
export async function saveSubscription(copy: SubscriptionCopy): Promise<void> {
  const isTier = isServerProduct(copy.product);
  if (await familyChanged(copy.id, isTier)) return;
  const tag = `${copy.provider}:`;
  const [exists] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, copy.userId))
    .limit(1);
  if (!exists) {
    logger.warn({ subscription: copy.id }, `${tag} the user no longer exists`);
    return;
  }

  const version = copy.version;
  const billing = {
    provider: copy.provider,
    status: copy.status,
    currentPeriodEnd: copy.currentPeriodEnd,
    cancelAtPeriodEnd: copy.cancelAtPeriodEnd,
    pastDueSince: copy.pastDueSince,
    amount: copy.amount,
    currency: copy.currency,
    recurringInterval: copy.recurringInterval,
    pendingProduct: copy.pendingProduct,
    pendingInterval: copy.pendingInterval,
    pendingAppliesAt: copy.pendingAppliesAt,
    updatedAt: version,
  };
  /** On update, one that was already unpaid keeps the date it became unpaid. */
  const pastDueOnUpdate = (stored: SQL) =>
    copy.keepPastDueSince === true && copy.status === 'past_due' && copy.pastDueSince !== null
      ? sql`coalesce(${stored}, ${copy.pastDueSince.toISOString()}::timestamptz)`
      : copy.pastDueSince;

  if (isTier) {
    if (copy.guildId === null) {
      logger.warn({ subscription: copy.id }, `${tag} server tier without a server`);
      return;
    }
    const guildId = copy.guildId;
    const [guild] = await db
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    if (!guild) {
      logger.warn({ subscription: copy.id }, `${tag} the server no longer exists`);
      return;
    }
    const tier = tierOf(copy.product === 'tier2' ? 'tier2' : 'tier1');
    await db
      .insert(schema.guildSubscriptions)
      .values({
        id: generate(),
        guildId,
        subscriberUserId: copy.userId,
        providerSubscriptionId: copy.id,
        providerCustomerId: copy.customerId,
        tier,
        ...billing,
      })
      .onConflictDoUpdate({
        target: schema.guildSubscriptions.providerSubscriptionId,
        set: {
          tier,
          ...billing,
          pastDueSince: pastDueOnUpdate(sql`"guild_subscriptions"."past_due_since"`),
          ...(copy.customerId === null ? {} : { providerCustomerId: copy.customerId }),
        },
        // Neither an older version than what's stored, nor anything after a refund. With the
        // table's name: inside ON CONFLICT, the bare column is ambiguous with EXCLUDED's.
        setWhere: sql`"guild_subscriptions"."updated_at" <= ${version.toISOString()}::timestamptz and "guild_subscriptions"."refunded_at" is null`,
      });
    await recomputeTier(guildId);
    // To whoever pays for it, even if the tier doesn't change (a renewal, a change scheduled
    // for the next one): their Billing, open in another session, is fetched again. The
    // `GUILD_TIER_UPDATE` only goes out if what the whole server sees changes.
    await announceSubscription(copy.userId);
    return;
  }

  const plan = copy.product === 'pro' ? ('pro' as const) : ('plus' as const);
  const customerId = copy.customerId ?? '';
  const [row] = await db
    .insert(schema.subscriptions)
    .values({
      id: generate(),
      userId: copy.userId,
      providerSubscriptionId: copy.id,
      providerCustomerId: customerId,
      plan,
      ...billing,
    })
    .onConflictDoUpdate({
      target: schema.subscriptions.providerSubscriptionId,
      set: {
        plan,
        providerCustomerId: customerId,
        ...billing,
        pastDueSince: pastDueOnUpdate(sql`"subscriptions"."past_due_since"`),
      },
      setWhere: sql`"subscriptions"."updated_at" <= ${version.toISOString()}::timestamptz and "subscriptions"."refunded_at" is null`,
    })
    .returning({ boostedGuildId: schema.subscriptions.boostedGuildId });
  await announceSubscription(copy.userId);
  if (row?.boostedGuildId) await recomputeTier(row.boostedGuildId);
}

/**
 * A full refund (or a dispute) revokes right away and for good (docs/06): the subscription is
 * `expired` with `refunded_at`, and nothing the provider says later brings it back.
 */
export async function revokeRefundedSubscription(providerSubscriptionId: string): Promise<void> {
  const now = new Date();
  const individual = await db
    .update(schema.subscriptions)
    .set({ refundedAt: now, status: 'expired' })
    .where(
      and(
        eq(schema.subscriptions.providerSubscriptionId, providerSubscriptionId),
        isNull(schema.subscriptions.refundedAt),
      ),
    )
    .returning({
      userId: schema.subscriptions.userId,
      boosted: schema.subscriptions.boostedGuildId,
    });
  for (const f of individual) {
    await announceSubscription(f.userId);
    if (f.boosted) await recomputeTier(f.boosted);
  }
  const guildSubs = await db
    .update(schema.guildSubscriptions)
    .set({ refundedAt: now, status: 'expired' })
    .where(
      and(
        eq(schema.guildSubscriptions.providerSubscriptionId, providerSubscriptionId),
        isNull(schema.guildSubscriptions.refundedAt),
      ),
    )
    .returning({
      guildId: schema.guildSubscriptions.guildId,
      userId: schema.guildSubscriptions.subscriberUserId,
    });
  for (const f of guildSubs) {
    await recomputeTier(f.guildId);
    await announceSubscription(f.userId);
  }
}

/**
 * Receives an already verified Stripe webhook. It stores it raw before anything else and
 * processes it only once per event id (`event.id`): Stripe retries, and processing a payment
 * twice could duplicate perks (docs/06). Returns
 * whether it has to be processed; processing goes separately, to answer right away.
 */
export async function recordWebhook(
  provider: 'stripe',
  eventId: string,
  type: string,
  payload: unknown,
): Promise<boolean> {
  const [inserted] = await db
    .insert(schema.processedWebhooks)
    .values({ eventId, provider, type, payload })
    .onConflictDoNothing()
    .returning({ eventId: schema.processedWebhooks.eventId });
  if (inserted) return true;

  // It was already there. It's only repeated if it failed and nobody is processing it now
  // (one minute).
  const [repeatable] = await db
    .update(schema.processedWebhooks)
    .set({ receivedAt: new Date(), error: null })
    .where(
      and(
        eq(schema.processedWebhooks.eventId, eventId),
        isNull(schema.processedWebhooks.processedAt),
        lte(schema.processedWebhooks.receivedAt, new Date(Date.now() - 60_000)),
      ),
    )
    .returning({ eventId: schema.processedWebhooks.eventId });
  return repeatable !== undefined;
}

/**
 * Runs what a recorded webhook does and leaves it marked: processed, or with its error (a
 * delivery of the same event a minute later tries it again, `recordWebhook`). One ignored on
 * purpose (another stack's, 0.0.30) is processed, with why in `error` (`ignored: …`).
 */
export async function processWebhook(
  eventId: string,
  type: string,
  run: () => Promise<{ readonly ignored: string } | undefined>,
): Promise<void> {
  try {
    const outcome = await run();
    const ignored = outcome ? `ignored: ${outcome.ignored}` : null;
    if (ignored !== null)
      logger.info({ eventId, type, why: outcome?.ignored }, 'billing: webhook ignored');
    await db
      .update(schema.processedWebhooks)
      .set({ processedAt: new Date(), error: ignored })
      .where(eq(schema.processedWebhooks.eventId, eventId));
  } catch (error) {
    logger.error({ err: error, eventId, type }, 'billing: webhook processing failed');
    await db
      .update(schema.processedWebhooks)
      .set({ error: error instanceof Error ? error.message : String(error) })
      .where(eq(schema.processedWebhooks.eventId, eventId));
  }
}

/**
 * What expires on its own, without a webhook: the end of an unpaid one's grace period and
 * the end of a cancellation's period. It becomes `expired`, the servers are recomputed and
 * everyone is told. Each API node runs it every few minutes; it's idempotent.
 */
export async function sweepExpired(now = new Date()): Promise<void> {
  const graceLimit = new Date(now.getTime() - GRACE_DAYS * DAY_MS);
  const individualExpires = or(
    and(
      eq(schema.subscriptions.status, 'canceled'),
      lte(schema.subscriptions.currentPeriodEnd, now),
    ),
    and(
      eq(schema.subscriptions.status, 'past_due'),
      lte(schema.subscriptions.pastDueSince, graceLimit),
    ),
  );
  const individual = await db
    .update(schema.subscriptions)
    .set({ status: 'expired' })
    .where(individualExpires)
    .returning({
      userId: schema.subscriptions.userId,
      boosted: schema.subscriptions.boostedGuildId,
    });
  for (const f of individual) {
    await announceSubscription(f.userId);
    if (f.boosted) await recomputeTier(f.boosted);
  }

  const guildSubs = await db
    .update(schema.guildSubscriptions)
    .set({ status: 'expired' })
    .where(
      or(
        and(
          eq(schema.guildSubscriptions.status, 'canceled'),
          lte(schema.guildSubscriptions.currentPeriodEnd, now),
        ),
        and(
          eq(schema.guildSubscriptions.status, 'past_due'),
          lte(schema.guildSubscriptions.pastDueSince, graceLimit),
        ),
      ),
    )
    .returning({ guildId: schema.guildSubscriptions.guildId });

  // Gifted plans that pass their date: they're recorded as ended (with nobody: nobody
  // removed them) and the user is told.
  const gifts = await db
    .update(schema.planGrants)
    .set({ endedAt: sql`${schema.planGrants.expiresAt}` })
    .where(and(isNull(schema.planGrants.endedAt), lte(schema.planGrants.expiresAt, now)))
    .returning({ userId: schema.planGrants.userId, guildId: schema.planGrants.guildId });
  for (const userId of new Set(gifts.flatMap((r) => (r.userId === null ? [] : [r.userId])))) {
    await announceSubscription(userId);
  }

  // And the servers whose tier expired (because of the above or because it was due).
  const expired = await db
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(lte(schema.guilds.tierExpiresAt, now))
    .limit(500);
  const guilds = new Set([
    ...guildSubs.map((f) => f.guildId),
    ...gifts.flatMap((r) => (r.guildId === null ? [] : [r.guildId])),
    ...expired.map((g) => g.id),
  ]);
  for (const guildId of guilds) await recomputeTier(guildId, now.getTime());
}

let sweep: NodeJS.Timeout | null = null;

export function startSweep(everyMs = 5 * 60 * 1000): void {
  if (sweep) return;
  sweep = setInterval(() => {
    sweepExpired().catch((error: unknown) => {
      logger.error({ err: error }, 'billing: the expiry sweep failed');
    });
  }, everyMs);
  sweep.unref();
}

/**
 * When purging an account (GDPR): its subscriptions end **right away** in Stripe, without
 * a refund (the account stops existing: it doesn't wait for the end of the period), they're
 * considered ended here and the servers it paid for are recomputed. Then its Stripe customer is
 * deleted (its invoices stay in Stripe, which keeps them for the tax records) and so is the row
 * that pointed to it. If Stripe fails it throws, and the purge retries on its next pass: nobody
 * can stay charged for a deleted account. A Polar one (before 0.0.29) is history: Polar isn't
 * called any more, and its row ends here like the others.
 */
export async function revokeSubscriptionsOf(userId: bigint): Promise<void> {
  const [individual, guildSubs] = await Promise.all([
    db.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, userId)).limit(50),
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.subscriberUserId, userId))
      .limit(200),
  ]);
  const live = [...individual, ...guildSubs].filter((f) => f.status !== 'expired');

  for (const row of live) {
    if (row.provider === 'stripe' && billingAvailable) {
      await stripeApi().cancelSubscription(row.providerSubscriptionId);
    }
  }

  await db
    .update(schema.subscriptions)
    .set({ status: 'expired', boostedGuildId: null })
    .where(eq(schema.subscriptions.userId, userId));
  await db
    .update(schema.guildSubscriptions)
    .set({ status: 'expired' })
    .where(eq(schema.guildSubscriptions.subscriberUserId, userId));
  // Whatever the staff had gifted them ends with the account.
  await db
    .update(schema.planGrants)
    .set({ endedAt: new Date() })
    .where(and(eq(schema.planGrants.userId, userId), isNull(schema.planGrants.endedAt)));

  const guilds = new Set([
    ...guildSubs.map((f) => f.guildId),
    ...individual.flatMap((f) => (f.boostedGuildId ? [f.boostedGuildId] : [])),
  ]);
  for (const guildId of guilds) await recomputeTier(guildId);

  // The customer, last: deleting it in Stripe would also cancel what's above, but without
  // leaving our copy right.
  const customer = await stripeCustomerIdOf(userId);
  if (customer !== null) {
    if (billingAvailable) await stripeApi().deleteCustomer(customer);
    await db.delete(schema.billingCustomers).where(eq(schema.billingCustomers.userId, userId));
  }
}

/** For the export (GDPR): their Stripe customer's id and since when, if they have one. */
export async function billingCustomerForExport(userId: bigint) {
  const [row] = await db
    .select({
      stripeCustomerId: schema.billingCustomers.stripeCustomerId,
      createdAt: schema.billingCustomers.createdAt,
    })
    .from(schema.billingCustomers)
    .where(eq(schema.billingCustomers.userId, userId))
    .limit(1);
  return row
    ? { stripeCustomerId: row.stripeCustomerId, since: row.createdAt.toISOString() }
    : null;
}

/** For the export (GDPR): plan, status and dates. The payment data stays with the provider. */
export async function subscriptionsForExport(userId: bigint) {
  const [individual, guildSubs, gifts] = await Promise.all([
    db.select().from(schema.subscriptions).where(eq(schema.subscriptions.userId, userId)).limit(50),
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.subscriberUserId, userId))
      .limit(200),
    db.select().from(schema.planGrants).where(eq(schema.planGrants.userId, userId)).limit(200),
  ]);
  const common = (f: (typeof individual)[number] | (typeof guildSubs)[number]) => ({
    status: f.status,
    amount: f.amount,
    currency: f.currency,
    interval: f.recurringInterval,
    currentPeriodEnd: f.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: f.cancelAtPeriodEnd,
    refundedAt: f.refundedAt?.toISOString() ?? null,
    since: f.createdAt.toISOString(),
  });
  return [
    ...individual.map((f) => ({ type: 'individual', plan: f.plan, ...common(f) })),
    ...guildSubs.map((f) => ({
      type: 'server',
      server: f.guildId.toString(),
      tier: f.tier,
      ...common(f),
    })),
    // What the staff gave them, without charge (docs/02, `plan_grants`), with its reason.
    ...gifts.map((r) => ({
      type: 'staff-gift',
      plan: r.plan,
      reason: r.reason,
      since: r.createdAt.toISOString(),
      until: r.expiresAt?.toISOString() ?? null,
      endedAt: r.endedAt?.toISOString() ?? null,
    })),
  ];
}

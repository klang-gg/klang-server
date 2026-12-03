/**
 * What's paid for a server when it's deleted (docs/06, "Stripe directo"): its paid tiers end and
 * whoever paid for them gets back what they didn't use. Before 0.0.29 it lived in
 * manage-subscription.ts and went to Polar.
 */
import { eq, hasBenefits, schema } from '@klang/db';
import { ErrorCode } from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { cancelAndRefundRemainder } from './refunds.js';
import { billingAvailable } from './stripe.js';

/**
 * Before deleting a server (its owner deletes it, or it goes with the account of whoever was
 * alone in it): its tiers are cancelled now in Stripe and whoever paid for them gets back the
 * unused part of the period, prorated, with a credit note on each invoice. Without this, the
 * row went in cascade and Stripe kept charging for a server that no longer exists. If Stripe
 * fails, it throws a 502 and the server isn't deleted: trying again is better than charging
 * someone for nothing (and the retry doesn't refund twice: `cancelAndRefundRemainder`).
 *
 * A tier charged through Polar (before 0.0.29) is history: Polar isn't called any more. Its row
 * ends with the server like the others; if it were still alive in Polar, the staff would cancel
 * it there by hand (docs/06; in production there were none when Polar was left).
 *
 * Whatever else gave it a tier is recovered by whoever gave it: a Pro's Tier 1 becomes free (the
 * foreign key sets it to null) and an Overture Pass's can be taken to another server right away,
 * without waiting the 30 days. Returns whom to notify after deleting it.
 */
export async function endGuildPaidTiers(guildId: bigint): Promise<bigint[]> {
  const [guildSubs, pros] = await Promise.all([
    db
      .select()
      .from(schema.guildSubscriptions)
      .where(eq(schema.guildSubscriptions.guildId, guildId))
      .limit(100),
    db
      .select({ userId: schema.subscriptions.userId })
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.boostedGuildId, guildId))
      .limit(100),
  ]);

  for (const row of guildSubs.filter((f) => hasBenefits(f))) {
    if (row.provider === 'stripe' && billingAvailable) {
      try {
        await cancelAndRefundRemainder(
          row.providerSubscriptionId,
          'Unused time: the server was deleted.',
          'server-deleted',
        );
      } catch (error) {
        logger.error(
          { err: error, guildId: guildId.toString(), subscription: row.providerSubscriptionId },
          'stripe: could not end a deleted server’s tier',
        );
        throw new ApiError(ErrorCode.BILLING_PROVIDER_ERROR, 502, {
          provider: 'The payment provider isn’t responding. Try again in a moment.',
        });
      }
    }
    await db
      .update(schema.guildSubscriptions)
      .set({ status: 'expired' })
      .where(eq(schema.guildSubscriptions.id, row.id));
  }

  // After Stripe: if it failed, the server stays and so does the pass's Tier 1 in it.
  const passes = await db
    .update(schema.overturePasses)
    .set({ boostedAt: null })
    .where(eq(schema.overturePasses.boostedGuildId, guildId))
    .returning({ userId: schema.overturePasses.userId });

  // They're told after deleting it (`deleteGuild`): their Tier 1 is no longer in that server.
  return [...new Set([...pros.map((p) => p.userId), ...passes.flatMap((p) => p.userId ?? [])])];
}

/**
 * The currency someone sees prices in and pays in (Klang 0.0.29, S2; docs/06, "Moneda"): euros
 * or dollars, with the same number.
 *
 * - The one they already pay Stripe in, if they've paid before: a Stripe customer has a single
 *   currency (its subscriptions and invoices), and Stripe refuses a second one. It's read from
 *   our own tables (what Stripe's webhooks wrote), so showing Settings › Subscription doesn't
 *   wait for Stripe.
 * - Otherwise, their country's (`currencyForCountry`), from Cloudflare's `CF-IPCountry`.
 * - Otherwise, null: the web shows the reference one (`CURRENCY`) and Stripe picks by where the
 *   buyer is.
 */
import { and, desc, eq, schema } from '@klang/db';
import { currencyForCountry, saleCurrencyOf, type Currency } from '@klang/shared';
import { isCloudflareIp } from '@klang/shared/server-only';
import type { FastifyRequest } from 'fastify';

import { db } from './db.js';
import { env } from './env.js';

/**
 * The country Cloudflare says a request comes from (`CF-IPCountry`), only if it really came
 * through Cloudflare (`BEHIND_CLOUDFLARE` and whoever talked to us is a Cloudflare IP, as for
 * the IP: ip.ts). `XX` (unknown) and `T1` (Tor) aren't countries.
 */
export function countryOf(request: FastifyRequest): string | null {
  return countryFrom(request.ip, request.headers['cf-ipcountry'], env.BEHIND_CLOUDFLARE);
}

/** `countryOf`, pure: who talked to us, the header and whether we're behind Cloudflare. */
export function countryFrom(
  previous: string,
  header: string | string[] | undefined,
  behindCloudflare: boolean,
): string | null {
  if (!behindCloudflare || !isCloudflareIp(previous)) return null;
  const country = typeof header === 'string' ? header.trim().toUpperCase() : '';
  return /^[A-Z]{2}$/.test(country) && country !== 'XX' && country !== 'T1' ? country : null;
}

/** The currency of the last thing this person paid with Stripe, or null if nothing yet. */
export async function paidCurrencyOf(userId: bigint): Promise<Currency | null> {
  const stripe = 'stripe' as const;
  const [individual, guild, pass] = await Promise.all([
    // subscriptions_user_id_idx
    db
      .select({ currency: schema.subscriptions.currency })
      .from(schema.subscriptions)
      .where(
        and(eq(schema.subscriptions.userId, userId), eq(schema.subscriptions.provider, stripe)),
      )
      .orderBy(desc(schema.subscriptions.id))
      .limit(1),
    // guild_subscriptions_subscriber_idx
    db
      .select({ currency: schema.guildSubscriptions.currency })
      .from(schema.guildSubscriptions)
      .where(
        and(
          eq(schema.guildSubscriptions.subscriberUserId, userId),
          eq(schema.guildSubscriptions.provider, stripe),
        ),
      )
      .orderBy(desc(schema.guildSubscriptions.id))
      .limit(1),
    // Without an index for any status (only for the live one): the table has at most
    // OVERTURE_TOTAL_SEATS rows plus the refunded ones.
    db
      .select({ currency: schema.overturePasses.currency })
      .from(schema.overturePasses)
      .where(
        and(eq(schema.overturePasses.userId, userId), eq(schema.overturePasses.provider, stripe)),
      )
      .limit(1),
  ]);
  for (const row of [individual[0], guild[0], pass[0]]) {
    const currency = saleCurrencyOf(row?.currency);
    if (currency) return currency;
  }
  return null;
}

/** What `GET /billing` says (`Billing.currency`) and what a new Checkout fixes. */
export async function saleCurrencyFor(
  userId: bigint,
  country: string | null,
): Promise<Currency | null> {
  return (await paidCurrencyOf(userId)) ?? (country === null ? null : currencyForCountry(country));
}

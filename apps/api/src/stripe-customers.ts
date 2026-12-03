/**
 * Each person's Stripe customer (Klang 0.0.29, docs/02, `billing_customers`). Stripe doesn't
 * find customers by an id of ours, as Polar did with `external_customer_id`: this table is the
 * way from a user to their customer (the Checkout, the portal, the staff's payments) and back (a
 * webhook without our metadata).
 */
import { eq, schema } from '@klang/db';
import { stripeCustomerLocales, type Language } from '@klang/shared';

import { db } from './db.js';
import { stripe } from './stripe.js';

export interface StripeCustomer {
  readonly id: string;
  /**
   * The currency the customer already pays in (lower case), or null if it hasn't paid anything
   * yet: a customer's subscriptions and invoices go in one currency (`checkoutCurrency`).
   */
  readonly currency: string | null;
}

/** The person's customer id, if they have one. */
export async function stripeCustomerIdOf(userId: bigint): Promise<string | null> {
  const [row] = await db
    .select({ id: schema.billingCustomers.stripeCustomerId })
    .from(schema.billingCustomers)
    .where(eq(schema.billingCustomers.userId, userId))
    .limit(1);
  return row?.id ?? null;
}

/** Whose a customer is, for a Stripe object without our `userId` in its metadata. */
export async function userOfStripeCustomer(customerId: string): Promise<bigint | null> {
  const [row] = await db
    .select({ userId: schema.billingCustomers.userId })
    .from(schema.billingCustomers)
    .where(eq(schema.billingCustomers.stripeCustomerId, customerId))
    .limit(1);
  return row?.userId ?? null;
}

/** Whether a customer's `preferred_locales` already are `wanted`, in the same order. */
export function sameLocales(
  current: readonly string[] | null | undefined,
  wanted: readonly string[],
): boolean {
  return current?.length === wanted.length && current.every((locale, i) => locale === wanted[i]);
}

/**
 * The person's customer, created the first time they go to pay, with their email (for Stripe's
 * receipts and invoices), their language (`preferred_locales`, Klang 0.0.30: the receipts,
 * invoices and credit notes Stripe emails go in it) and their `userId` in the metadata. Two
 * checkouts at once don't create two: the creation carries an idempotency key per person, so
 * Stripe answers both with the same customer, and the row is written once (the other insert
 * does nothing).
 *
 * An existing customer is read from Stripe for its currency (one call, while the Checkout's
 * price is looked up in parallel); if the person has changed language since, it's updated (a
 * second call, only then).
 */
export async function ensureStripeCustomer(
  userId: bigint,
  email: string,
  language: Language,
): Promise<StripeCustomer> {
  const locales = stripeCustomerLocales(language);
  const existing = await stripeCustomerIdOf(userId);
  if (existing !== null) {
    const customer = await stripe().customers.retrieve(existing);
    if (!customer.deleted) {
      if (!sameLocales(customer.preferred_locales, locales)) {
        await stripe().customers.update(customer.id, { preferred_locales: locales });
      }
      return { id: customer.id, currency: customer.currency ?? null };
    }
    // Deleted from Stripe's dashboard: a new one replaces it.
    await db.delete(schema.billingCustomers).where(eq(schema.billingCustomers.userId, userId));
  }

  const created = await stripe().customers.create(
    { email, preferred_locales: locales, metadata: { userId: userId.toString() } },
    // Stripe keeps idempotency keys for 24 h: plenty for two clicks at once. After a deleted
    // customer the key changes, or Stripe would answer with the deleted one. The language is in
    // it too: Stripe refuses a key reused with other parameters.
    {
      idempotencyKey: `klang:customer:${userId.toString()}:${existing ?? 'first'}:${locales.join(',')}`,
    },
  );
  await db
    .insert(schema.billingCustomers)
    .values({ userId, stripeCustomerId: created.id })
    .onConflictDoNothing();
  // Whatever got written first is the one that counts.
  return { id: (await stripeCustomerIdOf(userId)) ?? created.id, currency: null };
}

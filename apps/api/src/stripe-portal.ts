/**
 * Stripe's customer portal (Klang 0.0.29, docs/06, "El portal"): the card, the invoices and
 * receipts (the pass's too), paying an unpaid invoice, and the billing address Stripe Tax needs.
 * **Not** changing plan nor cancelling: that's done in Klang (manage-subscription.ts), which
 * knows the rules (a plan doesn't become a server's tier, a downgrade waits for the renewal).
 *
 * The portal's configuration is Klang's own (metadata `klang: portal`), created or brought up to
 * date by `pnpm --filter @klang/api products` and, if the CLI hasn't been run, created the first
 * time someone opens the portal (`openPortal`, billing.ts). The API remembers its id while it
 * runs: opening the portal is one call to Stripe. Nothing here touches the database, so the CLI
 * can use it.
 */
import { STRIPE_LOCALES, type Language } from '@klang/shared';
import type Stripe from 'stripe';

import { env } from './env.js';
import { stripe } from './stripe.js';

/** How Klang's configuration is found among the account's. */
export const PORTAL_METADATA_KEY = 'klang';
export const PORTAL_METADATA_VALUE = 'portal';

/** Where the portal goes back to: Settings › Subscription. */
export function settingsUrl(origin: string = env.WEB_ORIGIN): string {
  return new URL('/settings/subscription', origin).toString();
}

/**
 * What Klang's portal lets one do (pure, tested alone):
 * - the payment method (`payment_method_update`): when a renewal fails, the new card pays the
 *   open invoice;
 * - the invoices (`invoice_history`): see and download them, and pay one that's open (the portal
 *   shows it with its button when a subscription is unpaid);
 * - the billing address and name on the invoices (`customer_update`); not the email (Klang's
 *   account email is the one receipts go to) nor tax ids (Klang sells to people, S4);
 * - no plan changes, no cancelling, no pausing: Klang does those.
 */
export function portalConfigurationParams(
  origin: string = env.WEB_ORIGIN,
): Stripe.BillingPortal.ConfigurationCreateParams {
  return {
    name: 'Klang',
    business_profile: {
      privacy_policy_url: new URL('/legal/privacy', origin).toString(),
      terms_of_service_url: new URL('/legal/terms', origin).toString(),
    },
    default_return_url: settingsUrl(origin),
    features: {
      customer_update: { enabled: true, allowed_updates: ['address', 'name'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: false },
      subscription_update: { enabled: false },
      subscription_pause: { enabled: false },
    },
    login_page: { enabled: false },
    metadata: { [PORTAL_METADATA_KEY]: PORTAL_METADATA_VALUE },
  };
}

/** Klang's configuration among the account's active ones, or null. */
async function findConfiguration(): Promise<Stripe.BillingPortal.Configuration | null> {
  for await (const configuration of stripe().billingPortal.configurations.list({
    active: true,
    limit: 100,
  })) {
    if (configuration.metadata?.[PORTAL_METADATA_KEY] === PORTAL_METADATA_VALUE) {
      return configuration;
    }
  }
  return null;
}

let configurationId: string | null = null;

/** The configuration's id if it's already known in this process. */
export function knownPortalConfiguration(): string | null {
  return configurationId;
}

/**
 * The id of Klang's portal configuration: found, or created if it isn't there. With `update`
 * (the products CLI), an existing one is brought up to date with `portalConfigurationParams`.
 * Returns whether it was created, updated or already there.
 */
export async function ensurePortalConfiguration(
  options: { readonly update?: boolean } = {},
): Promise<{ id: string; action: 'created' | 'updated' | 'found' }> {
  const params = portalConfigurationParams();
  const existing = await findConfiguration();
  if (existing) {
    configurationId = existing.id;
    if (!options.update) return { id: existing.id, action: 'found' };
    const { metadata: _metadata, ...changes } = params;
    await stripe().billingPortal.configurations.update(existing.id, changes);
    return { id: existing.id, action: 'updated' };
  }
  // Two portals opened at once don't create two.
  const created = await stripe().billingPortal.configurations.create(params, {
    idempotencyKey: 'klang:portal-configuration:v1',
  });
  configurationId = created.id;
  return { id: created.id, action: 'created' };
}

/** The portal's language: the person's, in Stripe's code (the portal has the ten). */
export function portalLocale(language: Language): Stripe.BillingPortal.SessionCreateParams.Locale {
  return STRIPE_LOCALES[language];
}

/** The remembered one stopped working (deactivated in the Dashboard): look for it again. */
export function forgetPortalConfiguration(): void {
  configurationId = null;
}

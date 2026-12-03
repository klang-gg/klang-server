/**
 * Subscriptions (docs/06): buying, managing, Pro's Tier 1 and Stripe's webhooks (since 0.0.29;
 * Polar's old endpoint answers 410).
 */
import {
  ErrorCode,
  applyIncludedTierSchema,
  changePlanSchema,
  changeTierSchema,
  createCheckoutSchema,
  snowflakeSchema,
  type Billing,
  type ChangePreview,
  type CheckoutStarted,
} from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Stripe from 'stripe';
import { z } from 'zod';

import {
  applyIncludedTier,
  openPortal,
  createSubscriptionCheckout,
  billingOf,
} from '../billing.js';
import { ApiError } from '../errors.js';
import { acceptLanguageOf } from '../locale.js';
import {
  cancelRenewal,
  changeTerm,
  previewChange,
  undoPendingChange,
  resumeRenewal,
} from '../manage-subscription.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { countryOf } from '../sale-currency.js';
import { requireSession } from '../session.js';
import { processStripeWebhook, receiveStripeWebhook } from '../stripe-webhooks.js';
import { assertNotLimited } from '../validity.js';

const guildParams = z.object({ guildId: snowflakeSchema });

/**
 * The four actions on a subscription, and the preview of a change (0.0.30), for yours (`/billing/subscription`) and for the one you
 * pay in a server (`/billing/guilds/:guildId/subscription`). Each one calls Stripe: the same
 * quota as buying or opening the portal.
 */
function managementRoutes(
  app: FastifyInstance,
  base: string,
  guildOf: (request: FastifyRequest) => bigint | null,
): void {
  const withQuota = async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await requireSession(request);
    const guildId = guildOf(request);
    await enforce(BUCKETS.billing, session.userId.toString(), reply);
    return { userId: session.userId, guildId, account: session.account };
  };

  app.put(base, async (request, reply): Promise<Billing> => {
    const target =
      guildOf(request) === null
        ? changePlanSchema.parse(request.body)
        : changeTierSchema.parse(request.body);
    const { userId, guildId, account } = await withQuota(request, reply);
    // Moving up with a `purchases` limit: 3009 before Stripe (manage-subscription.ts).
    return changeTerm(userId, guildId, target, account);
  });
  app.get(`${base}/preview`, async (request, reply): Promise<ChangePreview> => {
    const target =
      guildOf(request) === null
        ? changePlanSchema.parse(request.query)
        : changeTierSchema.parse(request.query);
    const { userId, guildId } = await withQuota(request, reply);
    return previewChange(userId, guildId, target);
  });
  app.post(`${base}/cancel`, async (request, reply): Promise<Billing> => {
    const { userId, guildId } = await withQuota(request, reply);
    return cancelRenewal(userId, guildId);
  });
  app.post(`${base}/resume`, async (request, reply): Promise<Billing> => {
    const { userId, guildId } = await withQuota(request, reply);
    return resumeRenewal(userId, guildId);
  });
  app.delete(`${base}/pending-change`, async (request, reply): Promise<Billing> => {
    const { userId, guildId } = await withQuota(request, reply);
    return undoPendingChange(userId, guildId);
  });
}

function header(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function registerBillingRoutes(app: FastifyInstance): void {
  app.get('/api/v1/billing', async (request): Promise<Billing> => {
    const session = await requireSession(request);
    return billingOf(session.userId, countryOf(request));
  });

  app.post('/api/v1/billing/checkout', async (request, reply): Promise<CheckoutStarted> => {
    const session = await requireSession(request);
    const body = createCheckoutSchema.parse(request.body);
    // A `purchases` limit (docs/02, limiting features), before calling Stripe. Cancelling,
    // resuming, the portal and redeeming a gift code, always.
    assertNotLimited(session.account, 'purchases');
    await enforce(BUCKETS.billing, session.userId.toString(), reply);
    return createSubscriptionCheckout(
      session.userId,
      body,
      acceptLanguageOf(request.headers),
      countryOf(request),
    );
  });

  app.post('/api/v1/billing/portal', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.billing, session.userId.toString(), reply);
    return openPortal(session.userId, acceptLanguageOf(request.headers));
  });

  managementRoutes(app, '/api/v1/billing/subscription', () => null);
  managementRoutes(app, '/api/v1/billing/guilds/:guildId/subscription', (request) =>
    BigInt(guildParams.parse(request.params).guildId),
  );

  app.put('/api/v1/billing/boost', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = applyIncludedTierSchema.parse(request.body);
    // Each change recomputes two servers' tier and sends `GUILD_TIER_UPDATE` to both: its own
    // bucket, not only the global one (docs/09, the 0.0.22 review).
    await enforce(BUCKETS.boost, session.userId.toString(), reply);
    await applyIncludedTier(session.userId, guildId === null ? null : BigInt(guildId));
    return reply.status(204).send();
  });

  // The webhook goes in its own scope: it needs the raw body, unparsed, because the
  // signature is checked over the exact bytes (docs/06: "verify the signature before reading the
  // body"). Outside /api/v1/: it carries no session; what counts is the signature.
  void app.register((scope, _options, done) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_r, body, ready) => {
      ready(null, body);
    });

    // Polar's (until 0.0.28): Klang doesn't sell through Polar any more (docs/06). Polar may still
    // retry an old event for a while: 410 Gone, with nothing read or stored. What it sent before
    // stays in `processed_webhooks` as history.
    scope.post('/webhooks/polar', async (_request, reply) => reply.status(410).send());

    // Stripe's (0.0.29): its signature (`Stripe-Signature`, 5 minutes of tolerance) over the
    // raw body, and the idempotency by `event.id` (stripe-webhooks.ts).
    scope.post('/webhooks/stripe', async (request, reply) => {
      const body = typeof request.body === 'string' ? request.body : '';
      let event: Stripe.Event | null;
      try {
        event = await receiveStripeWebhook(body, header(request.headers['stripe-signature']));
      } catch (error) {
        if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
          throw new ApiError(ErrorCode.UNAUTHENTICATED, 403, {
            signature: 'The webhook signature isn’t valid.',
          });
        }
        throw error;
      }
      if (event !== null) {
        const received = event;
        // Answered now, processed afterwards: Stripe waits 20 s at most and retries a slow one.
        setImmediate(() => {
          void processStripeWebhook(received);
        });
      }
      return reply.status(200).send();
    });
    done();
  });
}

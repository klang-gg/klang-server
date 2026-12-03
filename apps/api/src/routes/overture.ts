/**
 * The Overture Pass (docs/06): the public status, buying it, the owner's side and redeeming
 * the gift codes. The webhook that assigns the number is Stripe's, with the others
 * (routes/billing.ts, stripe-webhooks.ts).
 */
import {
  redeemGiftCodeSchema,
  updateMyPassSchema,
  choosePassServerSchema,
  passCheckoutSchema,
  type OvertureStatus,
  type MyOverture,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { acceptLanguageOf } from '../locale.js';
import {
  redeemGiftCode,
  createPassCheckout,
  editMyPass,
  choosePassServer,
  joinPrivateServer,
  overtureStatus,
  myOverture,
} from '../overture.js';
import { BUCKETS, enforce, ipSubject } from '../rate-limit.js';
import { countryOf } from '../sale-currency.js';
import { requireSession } from '../session.js';
import { assertNotLimited } from '../validity.js';

export function registerOvertureRoutes(app: FastifyInstance): void {
  /**
   * Without a session, for the landing page and the app: the phase, the real counter and the
   * founders who have activated it. With its per-IP cap (server.ts, `RUTAS_PUBLICAS`).
   */
  app.get('/api/v1/overture', async (): Promise<OvertureStatus> => overtureStatus());

  app.get('/api/v1/overture/me', async (request): Promise<MyOverture> => {
    const session = await requireSession(request);
    return myOverture(session.userId);
  });

  app.post('/api/v1/overture/checkout', async (request, reply) => {
    const session = await requireSession(request);
    // Nothing to read: what an older web sent (the form's colours) is dropped.
    passCheckoutSchema.parse(request.body ?? {});
    // A `purchases` limit (docs/02, limiting features), before calling Stripe.
    assertNotLimited(session.account, 'purchases');
    await enforce(BUCKETS.billing, session.userId.toString(), reply);
    await enforce(BUCKETS.overtureCheckoutIp, ipSubject(request), reply);
    return createPassCheckout(session.userId, acceptLanguageOf(request.headers), {
      country: countryOf(request),
    });
  });

  app.patch('/api/v1/overture/me', async (request): Promise<MyOverture> => {
    const session = await requireSession(request);
    const changes = updateMyPassSchema.parse(request.body);
    return editMyPass(session.userId, changes);
  });

  app.put('/api/v1/overture/me/server', async (request, reply): Promise<MyOverture> => {
    const session = await requireSession(request);
    const { guildId } = choosePassServerSchema.parse(request.body);
    await enforce(BUCKETS.overture, session.userId.toString(), reply);
    return choosePassServer(session.userId, guildId === null ? null : BigInt(guildId));
  });

  app.post('/api/v1/overture/me/server/join', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.overture, session.userId.toString(), reply);
    return joinPrivateServer(session.userId);
  });

  app.post('/api/v1/gift-codes/redeem', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.redeemGift, session.userId.toString(), reply);
    const { code: code } = redeemGiftCodeSchema.parse(request.body);
    return redeemGiftCode(session.userId, code);
  });
}

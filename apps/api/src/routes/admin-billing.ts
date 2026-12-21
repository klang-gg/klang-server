/**
 * Billing in the team panel: subscriptions, payments and gifted plans. It's people's money,
 * so it's admins only; and everything —also looking at someone's billing data— goes in the
 * team's audit log (docs/02). The `details` keys (`what`, `after`) are stored, and the `after`
 * query parameter is wire.
 */
import {
  subscriptionActionSchema,
  createGrantSchema,
  grantListQuerySchema,
  subscriptionListQuerySchema,
  removeGrantSchema,
  paymentsQuerySchema,
  refundSchema,
  type AdminUserBilling,
  type AdminServerBilling,
  type AdminGrant,
  type AdminPage,
  type AdminPaymentsPage,
  type AdminSubscription,
  type AdminSubscriptionRow,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  cancelSubscriptionAtPeriodEnd,
  userBilling,
  guildBilling,
  createGrant,
  subscriptionDetails,
  listGrants,
  listSubscriptions,
  userPayments,
  subscriptionPayments,
  removeGrant,
  refundCharge,
  revokeNow,
} from '../admin-billing.js';
import { anyIdSchema, optionalInternalId } from '../staff-ids.js';
import { recordStaffAction, requireStaff } from '../staff.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });
/** A Stripe charge: `ch_…`, or `py_…` for some payment methods. */
const paymentParams = z.object({ paymentId: z.string().regex(/^(ch|py)_[A-Za-z0-9]{1,64}$/) });

export function registerAdminBillingRoutes(app: FastifyInstance): void {
  // --- Subscriptions ---

  app.get(
    '/api/admin/v1/subscriptions',
    async (request): Promise<AdminPage<AdminSubscriptionRow>> => {
      await requireStaff(request, { admin: true });
      return listSubscriptions(subscriptionListQuerySchema.parse(request.query));
    },
  );

  app.get('/api/admin/v1/subscriptions/:id', async (request): Promise<AdminSubscription> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const profile = await subscriptionDetails(id);
    await recordStaffAction({
      staffId: me.userId,
      action: 'billing_view',
      targetType: 'subscription',
      targetId: id,
    });
    return profile;
  });

  app.get(
    '/api/admin/v1/subscriptions/:id/payments',
    async (request): Promise<AdminPaymentsPage> => {
      const me = await requireStaff(request, { admin: true });
      const { id } = idParams.parse(request.params);
      const { after } = paymentsQuerySchema.parse(request.query);
      const payments = await subscriptionPayments(id, after);
      await recordStaffAction({
        staffId: me.userId,
        action: 'billing_view',
        targetType: 'subscription',
        targetId: id,
        details: { what: 'payments', after: after ?? null },
      });
      return payments;
    },
  );

  app.post('/api/admin/v1/subscriptions/:id/cancel', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { reason: reason } = subscriptionActionSchema.parse(request.body);
    await cancelSubscriptionAtPeriodEnd(id, me.userId, reason);
    return reply.status(204).send();
  });

  app.post('/api/admin/v1/subscriptions/:id/revoke', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { reason: reason } = subscriptionActionSchema.parse(request.body);
    await revokeNow(id, me.userId, reason);
    return reply.status(204).send();
  });

  // --- Payments ---

  app.get('/api/admin/v1/users/:id/payments', async (request): Promise<AdminPaymentsPage> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { after } = paymentsQuerySchema.parse(request.query);
    const payments = await userPayments(id, after);
    await recordStaffAction({
      staffId: me.userId,
      action: 'billing_view',
      targetType: 'user',
      targetId: id,
      details: { what: 'payments', after: after ?? null },
    });
    return payments;
  });

  app.post('/api/admin/v1/payments/:paymentId/refund', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { paymentId } = paymentParams.parse(request.params);
    const input = refundSchema.parse(request.body);
    await refundCharge(paymentId, input, me.userId);
    return reply.status(204).send();
  });

  // --- The billing part of the user and server profiles ---

  app.get('/api/admin/v1/users/:id/billing', async (request): Promise<AdminUserBilling> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const billing = await userBilling(id);
    await recordStaffAction({
      staffId: me.userId,
      action: 'billing_view',
      targetType: 'user',
      targetId: id,
    });
    return billing;
  });

  app.get('/api/admin/v1/guilds/:id/billing', async (request): Promise<AdminServerBilling> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const billing = await guildBilling(id);
    await recordStaffAction({
      staffId: me.userId,
      action: 'billing_view',
      targetType: 'guild',
      targetId: id,
    });
    return billing;
  });

  // --- Gifted plans ---

  app.get('/api/admin/v1/grants', async (request): Promise<AdminPage<AdminGrant>> => {
    await requireStaff(request, { admin: true });
    const { active: activeOnly, before } = grantListQuerySchema.parse(request.query);
    return listGrants({
      active: activeOnly === '1',
      before: optionalInternalId(before),
    });
  });

  app.post('/api/admin/v1/grants', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const input = createGrantSchema.parse(request.body);
    return reply.status(201).send(await createGrant(input, me.userId));
  });

  app.post('/api/admin/v1/grants/:id/revoke', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const { reason: reason } = removeGrantSchema.parse(request.body);
    await removeGrant(id, me.userId, reason);
    return reply.status(204).send();
  });
}

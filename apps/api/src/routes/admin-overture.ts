/**
 * The Overture Pass in the team panel (docs/06): the phases, the counter and the passes,
 * and revoking one without a refund. Refunding is the usual (the payment, in Billing): Stripe
 * sends `charge.refunded` and the pass is revoked by itself. It's people's money: admins
 * only, and everything goes in the team's audit log.
 *
 * The response fields (`numero`, `usuario`, `compradoEl`…) are the `AdminOverture` shape of
 * `@klang/shared`: wire, see the notes.
 */
import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  OVERTURE_TOTAL_SEATS,
  removeGrantSchema,
  type AdminOverture,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import {
  passCounts,
  overtureStatus,
  passesForPanel,
  currentHolds,
  revokePass,
} from '../overture.js';
import { recordStaffAction, requireStaff } from '../staff.js';

const PER_PAGE = 50;
const numberParams = z.object({
  number: z.coerce.number().int().min(1).max(OVERTURE_TOTAL_SEATS),
});
const pageQuery = z.object({
  /** The last number seen: the page continues from there. */
  after: z.coerce.number().int().min(0).max(OVERTURE_TOTAL_SEATS).default(0),
});

export function registerAdminOvertureRoutes(app: FastifyInstance): void {
  app.get('/api/admin/v1/overture', async (request): Promise<AdminOverture> => {
    await requireStaff(request, { admin: true });
    const { after } = pageQuery.parse(request.query);
    // Always up to date: the panel can't see a counter from ten seconds ago.
    const [status, counts, reservations, rows] = await Promise.all([
      overtureStatus(0),
      passCounts(),
      currentHolds(),
      passesForPanel(after, PER_PAGE + 1),
    ]);
    const page = rows.slice(0, PER_PAGE);
    return {
      status,
      ...counts,
      reservations: reservations,
      items: page.map(({ pass, username }) => ({
        number: pass.number,
        user:
          pass.userId === null
            ? null
            : { id: pass.userId.toString(), username: username ?? pass.userId.toString() },
        purchasedAt: pass.purchasedAt.toISOString(),
        status: pass.status,
        revokedAt: pass.revokedAt?.toISOString() ?? null,
        reason: pass.revokedReason,
        providerPaymentId: pass.providerPaymentId,
        amount: pass.amount,
        currency: pass.currency,
        serverId: pass.boostedGuildId?.toString() ?? null,
      })),
      next: rows.length > PER_PAGE ? String(page.at(-1)?.pass.number ?? after) : null,
    };
  });

  /** Revoking without a refund (a fraud, a chargeback). With a refund: the order, in Billing. */
  app.post('/api/admin/v1/overture/:number/revoke', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { number: passNumber } = numberParams.parse(request.params);
    const { reason } = removeGrantSchema.parse(request.body);
    const [pass] = await db
      .select({ userId: schema.overturePasses.userId })
      .from(schema.overturePasses)
      .where(eq(schema.overturePasses.number, passNumber))
      .limit(1);
    if (!pass || !(await revokePass(passNumber, 'staff'))) {
      throw new ApiError(ErrorCode.UNKNOWN_OVERTURE_PASS, 404);
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'overture_revoke',
      targetType: 'user',
      targetId: pass.userId ?? undefined,
      reason,
      // Stored key (`staff_audit_log.details`): see the notes.
      details: { number: passNumber },
    });
    return reply.status(204).send();
  });
}

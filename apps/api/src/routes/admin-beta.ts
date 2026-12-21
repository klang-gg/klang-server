/**
 * The closed beta codes in the team panel (phase 9): creating N at once, listing and
 * revoking them. It's platform configuration, so it's for admins; and everything goes in
 * the team's audit log.
 */
import {
  ErrorCode,
  createBetaCodesSchema,
  type AdminBetaCode,
  type BetaCodePage,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  BETA_PAGE_SIZE,
  toAdminBetaCode,
  createBetaCodes,
  listBetaCodes,
  revokeBetaCode,
} from '../beta.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { anyIdSchema } from '../staff-ids.js';
import { recordStaffAction, requireStaff } from '../staff.js';

// Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts).
const listQuery = z.object({ before: anyIdSchema.optional() });
const idParams = z.object({ id: anyIdSchema });

export function registerAdminBetaRoutes(app: FastifyInstance): void {
  app.get('/api/admin/v1/beta-invites', async (request): Promise<BetaCodePage> => {
    await requireStaff(request, { admin: true });
    const { before } = listQuery.parse(request.query);
    const items = await listBetaCodes(before);
    return {
      closed: env.BETA_CLOSED,
      items,
      next: items.length === BETA_PAGE_SIZE ? (items.at(-1)?.id ?? null) : null,
    };
  });

  app.post('/api/admin/v1/beta-invites', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const input = createBetaCodesSchema.parse(request.body);
    const created = await createBetaCodes(input, me.userId);
    await recordStaffAction({
      staffId: me.userId,
      action: 'beta_invite_create',
      targetType: 'beta_invite',
      // Stored keys (`staff_audit_log.details`): see the notes.
      details: {
        count: input.count,
        maxUses: input.maxUses,
        validDays: input.validDays,
        note: input.note ?? null,
      },
    });
    const body: AdminBetaCode[] = created.map((row) => toAdminBetaCode(row));
    return reply.status(201).send(body);
  });

  app.post('/api/admin/v1/beta-invites/:id/revoke', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const row = await revokeBetaCode({ id });
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'beta_invite_revoke',
      targetType: 'beta_invite',
      targetId: row.id,
      details: { code: row.code },
    });
    return reply.status(204).send();
  });
}

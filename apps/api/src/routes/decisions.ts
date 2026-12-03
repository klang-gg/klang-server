/**
 * The staff's decisions as the person sees them (0.0.22; docs/18, what the person sees;
 * docs/09): the list in Settings › Account › Staff decisions, one with its notice, and
 * appealing any of them, once. Only one's own (`notice_recipient_id`: the person, or a
 * server's owner): someone else's is one that doesn't exist (404). Never the internal note,
 * who decided nor who reported.
 *
 * They're reachable with a ban or a suspension too (session.ts): that's how one appeals.
 */
import { and, eq, schema } from '@klang/db';
import { ErrorCode, appealSchema, snowflakeSchema, type DecisionNotice } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { appealedOf, decisionsOf, toDecisionNotice } from '../decisions.js';
import { ApiError } from '../errors.js';
import { fileAppeal } from '../platform.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const idParams = z.object({ id: snowflakeSchema });
const PAGE = 20;

async function ownDecision(recipientId: bigint, id: bigint) {
  const [row] = await db
    .select()
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.id, id),
        eq(schema.platformSanctions.noticeRecipientId, recipientId),
      ),
    )
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_SANCTION, 404);
  return row;
}

export function registerDecisionRoutes(app: FastifyInstance): void {
  app.get(
    '/api/v1/users/@me/decisions',
    async (request): Promise<{ items: DecisionNotice[]; next: string | null }> => {
      const session = await requireSession(request);
      const { before } = z.object({ before: snowflakeSchema.optional() }).parse(request.query);
      const rows = await decisionsOf(
        session.userId,
        before === undefined ? undefined : BigInt(before),
        PAGE,
      );
      const appealed = await appealedOf(rows.map((row) => row.id));
      const items = rows.map((row) => toDecisionNotice(row, appealed.has(row.id)));
      return { items, next: items.length === PAGE ? (items.at(-1)?.id ?? null) : null };
    },
  );

  app.get('/api/v1/users/@me/decisions/:id', async (request): Promise<DecisionNotice> => {
    const session = await requireSession(request);
    const { id } = idParams.parse(request.params);
    const row = await ownDecision(session.userId, BigInt(id));
    return toDecisionNotice(row, (await appealedOf([row.id])).has(row.id));
  });

  /**
   * Any decision is appealed once, from its notice (docs/18, point 3), while it isn't lifted:
   * it goes into the staff's queue as an `appeal`. A `reports` limit doesn't stop it: it's
   * another route. The appeal's bucket, as `/sanction/appeal`.
   */
  app.post('/api/v1/users/@me/decisions/:id/appeal', async (request, reply) => {
    const session = await requireSession(request);
    const { id } = idParams.parse(request.params);
    const { text } = appealSchema.parse(request.body);
    await enforce(BUCKETS.report, session.userId.toString(), reply);
    const row = await ownDecision(session.userId, BigInt(id));
    if (row.revokedAt !== null) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        appeal: 'This decision has already been lifted.',
      });
    }
    // Once, atomically (two requests at once file one appeal).
    await fileAppeal({
      sanctionId: row.id,
      userId: session.userId,
      guildId: row.guildId,
      text,
      already: 'You’ve already appealed this decision.',
    });
    return reply.status(204).send();
  });
}

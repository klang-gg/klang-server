/** The bell (docs/03): the list, marking as read and acknowledging a team warning. */
import { and, eq, isNull, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, readNotificationsSchema, snowflakeSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { listNotifications, markNotificationsRead } from '../notifications.js';
import { requireSession } from '../session.js';

const listQuery = z.object({ before: snowflakeSchema.optional() });
const idParams = z.object({ id: snowflakeSchema });

export function registerNotificationRoutes(app: FastifyInstance): void {
  app.get('/api/v1/users/@me/notifications', async (request) => {
    const session = await requireSession(request);
    const { before } = listQuery.parse(request.query);
    return listNotifications(session.userId, before === undefined ? undefined : BigInt(before));
  });

  app.post('/api/v1/users/@me/notifications/read', async (request, reply) => {
    const session = await requireSession(request);
    const { ids } = readNotificationsSchema.parse(request.body);
    await markNotificationsRead(session.userId, ids === undefined ? null : ids.map(BigInt));
    return reply.status(204).send();
  });

  /**
   * "I've read the warning". Only one's own warnings, not revoked; acknowledging it twice
   * does nothing. The warning's notification is marked read with it.
   */
  app.post('/api/v1/users/@me/sanctions/:id/acknowledge', async (request, reply) => {
    const session = await requireSession(request);
    const { id } = idParams.parse(request.params);
    const [row] = await db
      .update(schema.platformSanctions)
      .set({ acknowledgedAt: new Date() })
      .where(
        and(
          eq(schema.platformSanctions.id, BigInt(id)),
          eq(schema.platformSanctions.userId, session.userId),
          eq(schema.platformSanctions.type, 'warning'),
          isNull(schema.platformSanctions.acknowledgedAt),
        ),
      )
      .returning({ id: schema.platformSanctions.id });
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_SANCTION, 404);

    const [notification] = await db
      .select({ id: schema.notifications.id })
      .from(schema.notifications)
      .where(
        and(
          eq(schema.notifications.userId, session.userId),
          eq(schema.notifications.sanctionId, row.id),
        ),
      )
      .limit(1);
    if (notification) await markNotificationsRead(session.userId, [notification.id]);
    await publishToUser(session.userId, GatewayEvent.WARNING_ACKNOWLEDGED, { id });
    return reply.status(204).send();
  });
}

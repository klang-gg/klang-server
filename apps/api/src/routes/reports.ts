/**
 * What platform moderation (phase 6) lets anyone do: report, see how their reports ended
 * up, and —if they have a sanction— see it and appeal it once.
 */
import { desc, eq, schema } from '@klang/db';
import { ErrorCode, appealSchema, createReportSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { db } from '../db.js';
import { toDecisionNotice } from '../decisions.js';
import { ApiError } from '../errors.js';
import { createReport, toMyReport, alreadyAppealed, fileAppeal } from '../platform.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import { activeSanction, assertNotLimited } from '../validity.js';

export function registerReportRoutes(app: FastifyInstance): void {
  app.post('/api/v1/reports', async (request, reply) => {
    const session = await requireSession(request);
    const input = createReportSchema.parse(request.body);
    // A `reports` limit (docs/02, limiting features): appealing goes by another route.
    assertNotLimited(session.account, 'reports');
    await enforce(BUCKETS.report, session.userId.toString(), reply);

    const row = await createReport(session.userId, input);
    return reply.status(201).send(toMyReport(row));
  });

  app.get('/api/v1/users/@me/reports', async (request) => {
    const session = await requireSession(request);
    const rows = await db
      .select()
      .from(schema.reports)
      .where(eq(schema.reports.reporterId, session.userId))
      .orderBy(desc(schema.reports.id))
      .limit(50);
    return rows.map(toMyReport);
  });

  /**
   * The sanction that keeps them from using the app, with its reason and, from 0.0.22, its
   * whole notice (`DecisionNotice`); 204 if there's none.
   */
  app.get('/api/v1/users/@me/sanction', async (request, reply) => {
    const session = await requireSession(request);
    const sanction = await activeSanction(session.userId);
    if (!sanction) return reply.status(204).send();
    return toDecisionNotice(sanction, await alreadyAppealed(sanction.id));
  });

  /** Appealing the sanction in force: once. The appeal goes into the team's queue. */
  app.post('/api/v1/users/@me/sanction/appeal', async (request, reply) => {
    const session = await requireSession(request);
    const { text } = appealSchema.parse(request.body);
    await enforce(BUCKETS.report, session.userId.toString(), reply);

    const sanction = await activeSanction(session.userId);
    if (!sanction) throw new ApiError(ErrorCode.INVALID_BODY, 400);
    await fileAppeal({
      sanctionId: sanction.id,
      userId: session.userId,
      text,
      already: 'You’ve already appealed this sanction.',
    });
    return reply.status(204).send();
  });
}

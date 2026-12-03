/**
 * Modified clients (docs/02, modified clients; docs/09): the web reports that the app
 * used to sign in is modified (a tampered `app.asar` faking Pro, for instance) and here who
 * and when is recorded, with the signals seen.
 *
 * It's security and anti-fraud, and nothing else: it doesn't block, sanction or change what
 * the API allows (the server always decides that with the real plan). What arrives is sent
 * by the client itself, so it only counts as a hint: whoever removes it from their copy
 * stops showing up, and whoever sends it without having it modified only records themselves.
 */
import { schema } from '@klang/db';
import { reportModifiedClientSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { db } from '../db.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

export function registerModifiedClientRoutes(app: FastifyInstance): void {
  /**
   * Records (or updates) the caller's modified client: one row per account, with this
   * time's signals and the date. No other client data.
   */
  app.post('/api/v1/users/@me/modified-client', async (request, reply) => {
    const session = await requireSession(request);
    const { signals } = reportModifiedClientSchema.parse(request.body);
    await enforce(BUCKETS.modifiedClient, session.userId.toString(), reply);

    // From JavaScript and not with `now()`: the panel's cursor is in milliseconds (schema).
    const now = new Date();
    await db
      .insert(schema.modifiedClients)
      .values({ userId: session.userId, signals, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({
        target: schema.modifiedClients.userId,
        set: { signals, lastSeenAt: now },
      });
    request.log.info({ userId: session.userId.toString(), signals }, 'modified client');
    return reply.status(204).send();
  });
}

/**
 * The phone of the current session (docs/19, M2; docs/02, `push_devices`). The app registers it
 * when it starts with a session and when the system gives it a new token, and forgets it when
 * signing out (the session's end takes it anyway: `ON DELETE CASCADE`).
 *
 * Only the caller's own session: there's no id in the path, so nobody can touch another's.
 */
import { pushDeviceRequestSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { forgetDevice, registerDevice } from '../push/devices.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

export function registerPushDeviceRoutes(app: FastifyInstance): void {
  /** `{ platform, token, locale }`: this session's phone, created or updated. 204. */
  app.put('/api/v1/users/@me/push-device', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.pushDevice, session.userId.toString(), reply);
    const device = pushDeviceRequestSchema.parse(request.body);
    await registerDevice(session.userId, BigInt(session.sessionId), device);
    return reply.status(204).send();
  });

  /** This session's phone stops getting notifications. 204, also if it had none. */
  app.delete('/api/v1/users/@me/push-device', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.pushDevice, session.userId.toString(), reply);
    await forgetDevice(BigInt(session.sessionId));
    return reply.status(204).send();
  });
}

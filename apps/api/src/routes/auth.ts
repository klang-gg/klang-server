/**
 * Mounts Better Auth inside Fastify. Only the protocol bridge is here: the configuration
 * lives in `auth.ts`.
 */
import type { FastifyInstance } from 'fastify';

import { auth } from '../auth.js';
import { sendWebResponse, toWebRequest } from '../http.js';

export function registerAuthRoutes(app: FastifyInstance): void {
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    handler: async (request, reply) => {
      await sendWebResponse(await auth.handler(toWebRequest(request)), reply);
    },
  });
}

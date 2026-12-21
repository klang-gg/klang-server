/**
 * Mounts Better Auth inside Fastify. Only the protocol bridge is here: the configuration
 * lives in `auth.ts`.
 */
import { SESSION_TOKEN_HEADER, TWO_FACTOR_HEADER } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { auth } from '../auth.js';
import { sendWebResponse, toWebRequest } from '../http.js';
import { isNativeRequest } from '../native-session.js';

/**
 * Never out: the `bearer` plugin asks CORS to expose the session token
 * (`Access-Control-Expose-Headers: set-auth-token`), and the API exposes nothing to a browser.
 */
const EXPOSE_HEADERS = 'access-control-expose-headers';
/** What a browser's request doesn't get either: the session token and the two-factor challenge. */
const FOR_BROWSERS: ReadonlySet<string> = new Set([
  EXPOSE_HEADERS,
  SESSION_TOKEN_HEADER,
  TWO_FACTOR_HEADER,
]);
/** The native app's (docs/19 §5, native-session.ts). */
const FOR_NATIVE: ReadonlySet<string> = new Set([EXPOSE_HEADERS]);

export function registerAuthRoutes(app: FastifyInstance): void {
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    handler: async (request, reply) => {
      const response = await auth.handler(toWebRequest(request));
      await sendWebResponse(response, reply, isNativeRequest(request) ? FOR_NATIVE : FOR_BROWSERS);
    },
  });
}

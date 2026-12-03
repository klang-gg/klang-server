/**
 * `POST /api/secret-scanning/github`: GitHub's secret scanning partner endpoint (Klang 0.0.26,
 * U10; the logic and the contract in secret-scanning.ts; docs/09, "Fuera de `/api/v1`").
 *
 * Server to server: no session, no cookies, no CORS (server.ts), outside `/api/v1`. What counts
 * is GitHub's signature, checked over the exact bytes received, so this route has its own scope
 * with a JSON parser that hands over the raw body, capped at `SECRET_SCANNING_BODY_LIMIT`. The
 * per-IP limit goes first, before the body is read or anything is verified.
 */
import { ErrorCode } from '@klang/shared';
import type { FastifyInstance } from 'fastify';

import { ApiError } from '../errors.js';
import { ipSubject } from '../ip.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import {
  KeysUnavailableError,
  SECRET_SCANNING_BODY_LIMIT,
  handleLeaks,
  leakListSchema,
  verifyGithubSignature,
  type LeakFeedback,
  type SecretScanningKeys,
} from '../secret-scanning.js';

export const SECRET_SCANNING_ROUTE = '/api/secret-scanning/github';

function header(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/** The signature is missing, names a key GitHub doesn't publish, or doesn't match. */
function badSignature(): ApiError {
  // `signature`: what failed.
  return new ApiError(ErrorCode.UNAUTHENTICATED, 401, {
    signature: 'The GitHub signature isn’t valid.',
  });
}

export function registerSecretScanningRoutes(app: FastifyInstance, keys: SecretScanningKeys): void {
  void app.register((scope, _options, done) => {
    // Only JSON, as bytes: anything else is a 415.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: SECRET_SCANNING_BODY_LIMIT },
      (_request, body, ready) => {
        ready(null, body);
      },
    );

    scope.post(
      SECRET_SCANNING_ROUTE,
      {
        bodyLimit: SECRET_SCANNING_BODY_LIMIT,
        onRequest: async (request, reply) => {
          await enforce(BUCKETS.secretScanning, ipSubject(request), reply);
        },
      },
      async (request): Promise<LeakFeedback[]> => {
        const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const keyId = header(request.headers['github-public-key-identifier']);
        const signature = header(request.headers['github-public-key-signature']);
        if (keyId === '' || keyId.length > 256 || signature === '') throw badSignature();

        let key;
        try {
          key = await keys.keyFor(keyId);
        } catch (error) {
          // GitHub's keys can't be loaded: it can't be checked now, and GitHub tries again.
          if (error instanceof KeysUnavailableError) {
            throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503);
          }
          throw error;
        }
        if (key === null || !verifyGithubSignature(raw, signature, key)) throw badSignature();

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new ApiError(ErrorCode.INVALID_BODY, 400);
        }
        // 200 with the feedback: one entry per token, in order (secret-scanning.ts).
        return handleLeaks(leakListSchema.parse(parsed));
      },
    );
    done();
  });
}

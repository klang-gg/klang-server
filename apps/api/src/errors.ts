/**
 * The API's error format: always `{ code, message, details? }`,
 * where `code` is our internal code and the HTTP status travels separately.
 * A stacktrace never goes out to the client.
 */
import { ERROR_MESSAGES, ErrorCode, type ApiErrorBody } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

import { reportError } from './sentry.js';

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(code: ErrorCode, status: number, details?: unknown) {
    super(ERROR_MESSAGES[code]);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * The member a moderation action is about isn't in the server (services/moderation.ts). In
 * `/api/v1` it answers exactly as the plain `ApiError` with the code each route always gave
 * (`UNKNOWN_GUILD` or `UNKNOWN_USER`); `/api/v10` tells it apart and answers Discord's
 * `10007 Unknown Member`.
 */
export class UnknownMemberError extends ApiError {
  constructor(code: ErrorCode = ErrorCode.UNKNOWN_GUILD) {
    super(code, 404);
    this.name = 'UnknownMemberError';
  }
}

/**
 * There's no ban to read or lift (services/moderation.ts). Only `/api/v10` asks for it (Discord's
 * `10026 Unknown Ban`): `/api/v1` lifts a ban that isn't there without complaining, as always.
 */
export class UnknownBanError extends ApiError {
  constructor() {
    super(ErrorCode.UNKNOWN_USER, 404);
    this.name = 'UnknownBanError';
  }
}

function bodyOf(error: ApiError): ApiErrorBody {
  return error.details === undefined
    ? { code: error.code, message: error.message }
    : { code: error.code, message: error.message, details: error.details };
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((_request: FastifyRequest, reply: FastifyReply) => {
    const error = new ApiError(ErrorCode.UNKNOWN_ERROR, 404);
    return reply.status(404).send(bodyOf(error));
  });

  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof ApiError) {
      return reply.status(error.status).send(bodyOf(error));
    }

    if (error instanceof ZodError) {
      const invalid = new ApiError(
        ErrorCode.INVALID_BODY,
        400,
        error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      );
      return reply.status(400).send(bodyOf(invalid));
    }

    // Fastify's 4xx (body too large, unsupported content type…) are the client's fault:
    // they're reported as such, in our format and without their internal message.
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.status(status).send(bodyOf(new ApiError(ErrorCode.INVALID_BODY, status)));
    }

    // Anything else is our fault: it's logged in full and the client only gets the
    // generic code.
    request.log.error({ err: error }, 'unhandled error');
    // The route as a template (`/api/v1/channels/:channelId`), not the URL: no ids or queries.
    reportError(error, {
      route: request.routeOptions.url ?? 'unknown',
      method: request.method,
    });
    const internal = new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    return reply.status(500).send(bodyOf(internal));
  });
}

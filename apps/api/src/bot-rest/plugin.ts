/**
 * `/api/v10`, the REST API for bots written for Discord's API (Klang 0.0.25; docs/07, point 3;
 * docs/12, 5 and 12; docs/09, the bots and public API section), and `/api/v9` as its alias. A
 * Fastify plugin of its own, encapsulated, so nothing of it leaks into `/api/v1` and the other way
 * round:
 *
 * - **Authentication**: `Authorization: Bot <token>` (auth.ts), checked in `onRequest`, before
 *   the body is read. No cookies (a session doesn't open it) and no CORS (server.ts leaves these
 *   paths out). `BOTS_ENABLED` off: everything answers 401.
 * - **JSON** read with `parseJsonBody`: some libraries send ids as JSON numbers, and a plain
 *   `JSON.parse` rounds a 19-digit one. Broken JSON is `50109`. A form (`multipart/form-data`,
 *   files, 0.0.27) stays a stream for the routes that take files (attachment-uploads.ts).
 * - **Errors** in Discord's shape (`{ code, message, errors? }`, `@klang/bot-api`'s map), and a
 *   route that doesn't exist is `404` with `{ "message": "404: Not Found", "code": 0 }`, never a
 *   `500`.
 * - **Rate limits** (limits.ts): the global one (50/s per bot), the routes' buckets with
 *   Discord's headers, and the invalid requests per IP.
 *
 * The routes themselves (routes-*.ts) only validate, call the domain services or the shared
 * reads with the bot as the actor, and convert. The ids that come in go through `fromAnyId`
 * (both kinds), and what goes out is always the compatible id.
 */
import {
  INVALID_JSON_RESPONSE,
  NOT_FOUND_RESPONSE,
  UNAUTHORIZED_RESPONSE,
  apiError,
  ApiJsonError,
  invalidFormBody,
  parseApiInput,
  parseJsonBody,
  rateLimitedBody,
  toApiErrorResponse,
  type ApiErrorResponse,
} from '@klang/bot-api';
import { ErrorCode } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ZodError } from 'zod';

import { UploadsBusyError, acceptMultipartBodies } from '../attachment-uploads.js';
import { env } from '../env.js';
import { ApiError, UnknownBanError, UnknownMemberError } from '../errors.js';
import { ipSubject } from '../ip.js';
import { reportError } from '../sentry.js';
import { accountState, isBlocked } from '../validity.js';

import { authenticateBot } from './auth.js';
import { retryAfterOf, setBotRequest } from './context.js';
import {
  BOT_BUCKETS,
  BotRateLimitedError,
  countInvalidRequest,
  enforceGlobal,
  ipBlockedFor,
} from './limits.js';
import { registerAutomodRoutes } from './routes-automod.js';
import { registerChannelRoutes } from './routes-channels.js';
import { registerCommandRoutes } from './routes-commands.js';
import { registerExpressionRoutes } from './routes-expressions.js';
import { registerGuildRoutes } from './routes-guilds.js';
import { INTERACTION_CALLBACK_ROUTE, registerInteractionRoutes } from './routes-interactions.js';
import { registerManagementRoutes } from './routes-management.js';
import { registerModerationRoutes } from './routes-moderation.js';
import { registerPinRoutes } from './routes-pins.js';
import { registerPollRoutes } from './routes-polls.js';
import { registerThreadRoutes } from './routes-threads.js';
import { registerUserRoutes } from './routes-users.js';
import { registerWebhookManagementRoutes } from './routes-webhooks.js';

/** The versions bots reach: 10, and 9 as an alias (docs/12, 5.1). */
export const BOT_API_PREFIXES = ['/api/v10', '/api/v9'] as const;

/** Whether a path is one of `/api/v10`'s or `/api/v9`'s (webhook aliases included). */
export function isBotApiPath(path: string): boolean {
  return /^\/api\/v(?:9|10)(?:\/|$)/i.test(path);
}

/**
 * `Content-Type: application/json`, exactly, without Fastify's `; charset=utf-8`: discord.py
 * (checked in 2.7.1) only parses a body as JSON when the header is that string, and reads
 * anything else as text, so it couldn't even sign in. JSON is UTF-8 by definition, so nothing is
 * lost. An `onSend` hook for the bots' API and the webhook routes.
 */
export function exactJsonContentType(
  _request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
  done: (error: null, payload: unknown) => void,
): void {
  const type = reply.getHeader('content-type');
  if (typeof type === 'string' && type.startsWith('application/json')) {
    reply.header('content-type', 'application/json');
  }
  done(null, payload);
}

/** An answer already in Discord's shape, thrown by a route (a `404`, a `50035`, a `50006`…). */
export class BotApiResponseError extends Error {
  constructor(readonly response: ApiErrorResponse) {
    super(response.body.message);
    this.name = 'BotApiResponseError';
  }
}

/** Validates with one of `@klang/bot-api`'s schemas: the data, or a `50035` thrown. */
export function apiInput<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const result = parseApiInput(schema, data);
  if (!result.ok) throw new BotApiResponseError(result.error);
  return result.data;
}

/** Discord's `404` for a route this API doesn't have. */
export function notFound(): never {
  throw new BotApiResponseError(NOT_FOUND_RESPONSE);
}

/** The only route that doesn't need a token: where to connect (as in Discord). */
const PUBLIC_ROUTE = '/gateway';

function send(reply: FastifyReply, response: ApiErrorResponse): FastifyReply {
  return reply.status(response.status).send(response.body);
}

/** Too many uploads at once (attachment-uploads.ts): a `429` of a shared resource, as Discord's. */
function sendUploadsBusy(reply: FastifyReply, error: UploadsBusyError): FastifyReply {
  reply.header('retry-after', String(error.retryAfterSeconds));
  reply.header('x-ratelimit-scope', 'shared');
  return reply.status(429).send(rateLimitedBody(error.retryAfterSeconds * 1000, false));
}

function sendRateLimited(reply: FastifyReply, error: BotRateLimitedError): FastifyReply {
  const global = error.scope === 'global';
  reply.header('retry-after', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  reply.header('x-ratelimit-scope', error.scope);
  if (global) reply.header('x-ratelimit-global', 'true');
  return reply.status(429).send(rateLimitedBody(error.retryAfterMs, global));
}

/**
 * Any error as `/api/v10` answers it, in Discord's shape: the plugin's error handler, and the
 * routes outside it that answer like it (an interaction's webhook routes, U6).
 */
export function sendBotApiError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof BotRateLimitedError) return sendRateLimited(reply, error);
  if (error instanceof BotApiResponseError) return send(reply, error.response);
  // Who a moderation action is about isn't in the server, or has no ban: Discord's codes.
  if (error instanceof UnknownMemberError) {
    return send(reply, apiError(404, ApiJsonError.UNKNOWN_MEMBER, 'Unknown Member'));
  }
  if (error instanceof UnknownBanError) {
    return send(reply, apiError(404, ApiJsonError.UNKNOWN_BAN, 'Unknown Ban'));
  }
  if (error instanceof UploadsBusyError) return sendUploadsBusy(reply, error);
  // A file over the plan's limit (attachment-uploads.ts): Discord's `40005`, with the limit.
  if (
    error instanceof ApiError &&
    error.code === ErrorCode.PLAN_LIMIT_REACHED &&
    error.status === 413
  ) {
    const details = error.details as Record<string, unknown> | undefined;
    const reason = Object.values(details ?? {}).find((value) => typeof value === 'string');
    return send(
      reply,
      apiError(
        413,
        ApiJsonError.REQUEST_ENTITY_TOO_LARGE,
        typeof reason === 'string'
          ? `Request entity too large: ${reason}`
          : 'Request entity too large',
      ),
    );
  }
  if (error instanceof ApiError) {
    const response = toApiErrorResponse(error.code, error.status, error.details);
    // Slowmode (`20016`): how long to wait, as with any 429.
    const seconds = retryAfterOf(request);
    if (error.code === ErrorCode.SLOWMODE_ACTIVE && seconds !== undefined) {
      reply.header('retry-after', String(seconds));
      return reply
        .status(response.status)
        .send({ ...response.body, retry_after: seconds, global: false });
    }
    return send(reply, response);
  }
  if (error instanceof ZodError) return send(reply, invalidFormBody(error.issues));
  if (error instanceof SyntaxError) return send(reply, INVALID_JSON_RESPONSE);

  // Fastify's own 4xx (a body too large, a content type it doesn't take…): the client's.
  const status = (error as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return send(
      reply,
      apiError(
        status,
        ApiJsonError.GENERAL,
        status === 413 ? '413: Request Entity Too Large' : `${String(status)}: Bad Request`,
      ),
    );
  }

  request.log.error({ err: error }, 'unhandled error');
  reportError(error, { route: request.routeOptions.url ?? 'unknown', method: request.method });
  return send(reply, apiError(500, ApiJsonError.GENERAL, '500: Internal Server Error'));
}

function registerErrors(instance: FastifyInstance): void {
  instance.setNotFoundHandler((_request, reply) => send(reply, NOT_FOUND_RESPONSE));
  instance.setErrorHandler(sendBotApiError);
}

/** JSON with the ids' digits kept, and forms with files (0.0.27) as a stream. */
function registerBodyParsers(instance: FastifyInstance): void {
  instance.removeAllContentTypeParsers();
  acceptMultipartBodies(instance);
  instance.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body: string, done) => {
      if (body.trim().length === 0) {
        done(null, undefined);
        return;
      }
      try {
        done(null, parseJsonBody(body));
      } catch {
        done(new BotApiResponseError(INVALID_JSON_RESPONSE), undefined);
      }
    },
  );
  instance.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body: Buffer, done) => {
    // An empty body is no body, whatever its type: aiohttp (discord.py) sends
    // `application/octet-stream` with `Content-Length: 0` on a PUT or POST without one, such as
    // adding a reaction or "is typing".
    if (body.length === 0) {
      done(null, undefined);
      return;
    }
    done(
      new BotApiResponseError(
        apiError(
          400,
          ApiJsonError.GENERAL,
          'Klang takes JSON bodies from bots, or multipart/form-data with files.',
        ),
      ),
      undefined,
    );
  });
}

/**
 * Who's asking, before anything else: an IP turned away (too many invalid requests), the token
 * (401), the bot's account (a platform ban is a 401 too) and the global limit.
 *
 * The owner's account counts too (U20, docs/02): their ban or suspension already suspended the
 * application (`owner_blocked`, so the token check fails), and this is the net for a decision a
 * 0.0.24 API took during the deploy; their feature limits (`direct_messages`) apply to the bot.
 * Both states are read at once, in the same round trip as before.
 */
function registerAuthentication(instance: FastifyInstance, prefix: string): void {
  instance.addHook('onRequest', async (request) => {
    const ip = ipSubject(request);
    const blocked = ipBlockedFor(ip);
    if (blocked > 0) throw new BotRateLimitedError(blocked, 'global');
    // A route that doesn't exist: its 404, without asking for anything.
    const route = request.routeOptions.url;
    if (route === undefined) return;
    if (!env.BOTS_ENABLED) throw new BotApiResponseError(UNAUTHORIZED_RESPONSE);
    if (route === `${prefix}${PUBLIC_ROUTE}`) {
      await enforceGlobal(BOT_BUCKETS.globalIp, ip);
      return;
    }
    // Answering an interaction (0.0.26, U6): its token authenticates it, as in Discord, and it
    // doesn't spend the bot's global limit. A wrong one spends the IP's (routes-interactions.ts).
    if (route === `${prefix}${INTERACTION_CALLBACK_ROUTE}`) return;

    const principal = await authenticateBot(request.headers.authorization);
    if (principal === null) {
      await enforceGlobal(BOT_BUCKETS.globalIp, ip);
      throw new BotApiResponseError(UNAUTHORIZED_RESPONSE);
    }
    const botId = principal.applicationId;
    const [account, owner] = await Promise.all([
      accountState(botId),
      accountState(principal.ownerId),
      enforceGlobal(BOT_BUCKETS.global, botId.toString()),
    ]);
    if (isBlocked(account) || isBlocked(owner)) {
      throw new BotApiResponseError(UNAUTHORIZED_RESPONSE);
    }
    setBotRequest(request, {
      principal,
      account: { ...account, limits: [...account.limits, ...owner.limits] },
    });
  });

  // Discord's invalid request limit: 401, 403 and 429 count against the IP; a `429` of a shared
  // resource (too many uploads at once) doesn't, as in Discord.
  instance.addHook('onResponse', async (request, reply) => {
    const status = reply.statusCode;
    if (status !== 401 && status !== 403 && status !== 429) return;
    if (status === 429 && reply.getHeader('x-ratelimit-scope') === 'shared') return;
    await countInvalidRequest(ipSubject(request)).catch((error: unknown) => {
      request.log.warn({ err: error }, 'bot api: cannot count an invalid request');
    });
  });
}

function botApi(prefix: string) {
  return (instance: FastifyInstance, _options: unknown, done: (error?: Error) => void): void => {
    registerBodyParsers(instance);
    instance.addHook('onSend', exactJsonContentType);
    registerErrors(instance);
    registerAuthentication(instance, prefix);
    registerUserRoutes(instance);
    registerGuildRoutes(instance);
    registerChannelRoutes(instance);
    registerModerationRoutes(instance);
    registerManagementRoutes(instance);
    registerThreadRoutes(instance);
    registerPinRoutes(instance);
    registerExpressionRoutes(instance);
    registerPollRoutes(instance);
    registerAutomodRoutes(instance);
    registerWebhookManagementRoutes(instance);
    registerCommandRoutes(instance);
    registerInteractionRoutes(instance);
    done();
  };
}

/** Mounts `/api/v10` and `/api/v9`. The webhook aliases live with the webhooks (routes/webhooks.ts). */
export function registerBotApi(app: FastifyInstance): void {
  for (const prefix of BOT_API_PREFIXES) {
    void app.register(botApi(prefix), { prefix });
  }
}

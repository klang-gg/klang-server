/**
 * What a request to `/api/v10` carries once its token is checked (the plugin's `onRequest`,
 * plugin.ts): the bot as an actor of the domain services (services/actor.ts) and the context
 * they take, with Discord's rate limit headers.
 */
import type { Bucket } from '@klang/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';

import type { BotActor, ServiceContext } from '../services/actor.js';
import type { AccountState } from '../validity.js';

import type { BotPrincipal } from './auth.js';
import { enforceRouteBucket } from './limits.js';

/** A request's bot: who it is, with its account state (read once, like a person's session). */
export interface BotRequest {
  readonly principal: BotPrincipal;
  readonly account: AccountState;
}

const bots = new WeakMap<FastifyRequest, BotRequest>();

export function setBotRequest(request: FastifyRequest, bot: BotRequest): void {
  bots.set(request, bot);
}

/**
 * The request's bot. Every route of `/api/v10` but `GET /gateway` runs after the token was
 * checked, so not having one is our bug: it throws instead of letting anything through.
 */
export function botOf(request: FastifyRequest): BotRequest {
  const bot = bots.get(request);
  if (bot === undefined) throw new Error('A /api/v10 route ran without its bot.');
  return bot;
}

/** The bot as the domain services take it: its user is its application's id. */
export function botActor(request: FastifyRequest): BotActor {
  const { principal, account } = botOf(request);
  return {
    kind: 'bot',
    userId: principal.applicationId,
    applicationId: principal.applicationId,
    account,
  };
}

/**
 * Spends a read's bucket (`READ_BUCKETS`, U20) for the request's bot: Discord's headers always,
 * and a `429` (scope `user`) if it's empty. Before anything is read.
 */
export function spendRead(
  request: FastifyRequest,
  reply: FastifyReply,
  bucket: Bucket,
): Promise<void> {
  return enforceRouteBucket(reply, bucket, botOf(request).principal.applicationId.toString());
}

/**
 * Spends a management bucket (`MANAGE_BUCKETS`, 0.0.26) for the request's bot in a server:
 * Discord's headers always, and a `429` if it's empty.
 */
export function spendManage(
  request: FastifyRequest,
  reply: FastifyReply,
  bucket: Bucket,
  guildId: bigint,
): Promise<void> {
  const botId = botOf(request).principal.applicationId.toString();
  return enforceRouteBucket(reply, bucket, `${botId}:${guildId.toString()}`);
}

/** The seconds a slowmode `429` (`20016`) says to wait, written by the service. */
const retryAfters = new WeakMap<FastifyRequest, number>();

export function retryAfterOf(request: FastifyRequest): number | undefined {
  return retryAfters.get(request);
}

/**
 * The services' context for a bot: the same buckets as a person's, told with Discord's headers
 * (limits.ts), and the slowmode's wait kept for the `429`'s body.
 */
export function botContext(request: FastifyRequest, reply: FastifyReply): ServiceContext {
  return {
    log: request.log,
    rateLimit: (bucket, subject) => enforceRouteBucket(reply, bucket, subject),
    retryAfter: (seconds) => {
      retryAfters.set(request, seconds);
    },
  };
}

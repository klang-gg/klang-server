/**
 * Who does something through a domain service (docs/12, 12.2; docs/02, domain services): a
 * person signed in to the app (`/api/v1`) or, from 0.0.25, a bot (`/api/v10`). The services
 * take it explicitly instead of a session, so both surfaces run the same checks, write the
 * same rows and emit the same events.
 *
 * A bot is a member like any other (its managed role carries the installation's
 * permissions) and goes through the same resolver. What changes for it is decided here, in
 * one place, and not in each route:
 *
 * - the server's verification level doesn't apply to it (docs/12, 11.4): `accessAs`;
 * - it has no plan of its own (docs/12, 12.5: its limits are the application's caps and its
 *   rate-limit buckets): `planHolderOf`;
 * - its rate-limit buckets are the route's (`ServiceContext.rateLimit`): `/api/v10` puts its
 *   global bucket and Discord's headers around the same per-action buckets.
 */
import type { Bucket } from '@klang/shared';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';

import type { ChannelAccess } from '../permissions.js';
import { enforce } from '../rate-limit.js';
import type { RequestSession } from '../session.js';
import type { AccountState } from '../validity.js';

/** A person, from their session. */
export interface UserActor {
  readonly kind: 'user';
  readonly userId: bigint;
  /** The account's decisions in force (validity.ts): its feature limits (`direct_messages`). */
  readonly account: Pick<AccountState, 'limits'>;
}

/**
 * A bot: the user of an application (`users.bot`, same id as the application, docs/02, bots
 * and applications). `account` is the bot user's state, read like a person's (a staff
 * decision can limit a bot too).
 */
export interface BotActor {
  readonly kind: 'bot';
  readonly userId: bigint;
  readonly applicationId: bigint;
  readonly account: Pick<AccountState, 'limits'>;
}

export type Actor = UserActor | BotActor;

/** The actor of a request to `/api/v1`, from the session it already resolved. */
export function userActor(session: RequestSession): UserActor {
  return { kind: 'user', userId: session.userId, account: session.account };
}

/**
 * What the route gives the service besides the actor: the log, and how a rate limit and a
 * wait are told to the client. The buckets and their subjects are the service's (the same for
 * everyone); the headers are the route's: `/api/v1` writes `x-ratelimit-*`, `/api/v10`
 * Discord's `X-RateLimit-*`.
 */
export interface ServiceContext {
  readonly log: FastifyBaseLogger;
  /** Spends a token of the bucket for that subject, or throws `RATE_LIMITED` (429). */
  readonly rateLimit: (bucket: Bucket, subject: string) => Promise<void>;
  /** The seconds to wait that go with a 429 the service throws itself (slowmode, `6009`). */
  readonly retryAfter: (seconds: number) => void;
}

/** The context of a request to `/api/v1`: the usual headers (rate-limit.ts). */
export function requestContext(request: FastifyRequest, reply: FastifyReply): ServiceContext {
  return {
    log: request.log,
    rateLimit: (bucket, subject) => enforce(bucket, subject, reply),
    retryAfter: (seconds) => {
      reply.header('retry-after', String(seconds));
    },
  };
}

/**
 * The channel access as it applies to this actor. A bot doesn't go through the server's
 * verification level (docs/12, 11.4: installing it isn't joining through an invite); a
 * person, unchanged. It doesn't touch the cached object.
 */
export function accessAs(actor: Actor, access: ChannelAccess): ChannelAccess {
  if (actor.kind === 'user' || access.verification === null) return access;
  return { ...access, verification: null };
}

/**
 * Whose plan counts for the plan limits (docs/06) of what the actor does: a person's own, and
 * nobody's for a bot, whose limits are its application's (docs/12, 12.5). With `null`,
 * `entitlementsInGuild` counts only the server's tier. No message action reads a plan today:
 * it's the hook for the first one that does (attachments by bots, 0.0.27).
 */
export function planHolderOf(actor: Actor): bigint | null {
  return actor.kind === 'bot' ? null : actor.userId;
}

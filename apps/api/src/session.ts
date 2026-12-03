import { ErrorCode } from '@klang/shared';
import type { FastifyRequest } from 'fastify';

import { auth } from './auth.js';
import { ApiError } from './errors.js';
import { routePath, toWebHeaders } from './http.js';
import { accountState, isBlocked, type AccountState } from './validity.js';

/** The only thing someone with a sanction in force can use: seeing it and appealing it. */
const SANCTIONED_ROUTES = '/api/v1/users/@me/sanction';
/** Their decisions, with their notice and the appeal (0.0.22): also with a sanction in force. */
const DECISIONS_ROUTES = '/api/v1/users/@me/decisions';
/** The only thing someone with a requested deletion can use: seeing it and cancelling it (phase 9). */
const DELETION_ROUTE = '/api/v1/users/@me/deletion';

export interface RequestSession {
  readonly userId: bigint;
  readonly isAnonymous: boolean;
  /** The Better Auth session: the admin panel records an entry for each one. */
  readonly sessionId: string;
  /** Whether this session was born from the two-factor code (auth.ts): the panel asks for it. */
  readonly twoFactorVerified: boolean;
  /**
   * The account's decisions in force (0.0.22, validity.ts): its feature limits are checked
   * by the limited routes from here, without another round trip (`assertNotLimited`).
   */
  readonly account: AccountState;
}

/**
 * A request resolves its session only once. The per-user rate limit needs to know who's
 * calling before the route runs, and without a cache that would be two queries per
 * request.
 */
const resolved = new WeakMap<FastifyRequest, RequestSession>();

/**
 * The cookies the session leaves when resolved, for the response (`sessionCookies`).
 * When a day has passed since last time (`updateAge`), Better Auth extends the session
 * seven more days in the database **and** sends the cookie with its new expiry. If the
 * cookie stayed in here, the browser kept the sign-in one and closed the session exactly
 * seven days later, however much the app was used (seen in production, October 2026).
 */
const pendingCookies = new WeakMap<FastifyRequest, string[]>();

/** What the response has to carry in `set-cookie` because of this request's session. */
export function sessionCookies(request: FastifyRequest): readonly string[] {
  return pendingCookies.get(request) ?? [];
}

/**
 * The caller's session, or 401. Every route touching a user's data goes through here:
 * the client hides buttons, the server decides.
 */
export async function requireSession(request: FastifyRequest): Promise<RequestSession> {
  const cached = resolved.get(request);
  if (cached) return cached;

  const { headers, response: session } = await auth.api.getSession({
    headers: toWebHeaders(request),
    returnHeaders: true,
  });
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) pendingCookies.set(request, cookies);
  if (!session) throw new ApiError(ErrorCode.UNAUTHENTICATED, 401);

  // With a platform sanction in force (phase 6) nothing can be done, except seeing the
  // sanction and appealing it (and, from 0.0.22, your decisions: their notice and appeal).
  // The check goes through the Valkey cache: it's every request, and the same read brings the
  // feature limits (validity.ts). By the route reached, not the raw text (http.ts, `routePath`).
  const path = routePath(request);
  const account = await accountState(BigInt(session.user.id));
  if (
    !path.startsWith(SANCTIONED_ROUTES) &&
    !path.startsWith(DECISIONS_ROUTES) &&
    isBlocked(account)
  ) {
    throw new ApiError(ErrorCode.ACCOUNT_SANCTIONED, 403);
  }

  // With the deletion requested (GDPR, phase 9) the account isn't used: one can only see
  // when and cancel it. The data comes in the session itself, without another query.
  const deletion = session.user.deletionScheduledFor;
  if (deletion != null && path !== DELETION_ROUTE) {
    throw new ApiError(ErrorCode.ACCOUNT_PENDING_DELETION, 403, {
      scheduledFor: new Date(deletion).toISOString(),
    });
  }

  const value: RequestSession = {
    userId: BigInt(session.user.id),
    isAnonymous: session.user.isAnonymous === true,
    sessionId: session.session.id,
    twoFactorVerified: session.session.twoFactorVerifiedAt != null,
    account,
  };
  resolved.set(request, value);
  return value;
}

/**
 * The session if there is one and it's valid; otherwise `null`, without an error. For the
 * public stuff that looks the same with or without a session (Discovery), where only whose
 * limit it is changes: the user's if signed in, their IP's if not. Without a cookie it
 * isn't even asked.
 */
export async function optionalSession(request: FastifyRequest): Promise<RequestSession | null> {
  if (request.headers.cookie === undefined && request.headers.authorization === undefined) {
    return null;
  }
  try {
    return await requireSession(request);
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

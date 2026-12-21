/**
 * The session of the native apps (docs/19 §5, Klang 0.0.32): a bearer token, not a cookie.
 *
 * The web keeps its HttpOnly cookie and nothing changes for it. The mobile app keeps the
 * session token in the system's secure store and sends it as `Authorization: Bearer <token>`
 * (Better Auth's `bearer` plugin, auth.ts), with a `fetch` that carries no cookies at all.
 *
 * Two rules keep the cookie's guarantee (a script on the web can't take the session away):
 *
 * - **The token only reaches requests a browser can't make.** Better Auth answers a sign-in with
 *   the token in `set-auth-token` and asks CORS to expose it; the bridge (routes/auth.ts)
 *   always drops that CORS header and only lets the token through to a request without
 *   `Origin`, without `Sec-Fetch-Site` and without cookies (`isNativeRequest`). A browser sends
 *   `Origin` on every POST and on every cross-origin request, `Sec-Fetch-Site` on everything
 *   (both are headers a page's script can't remove), and its cookie with every request it makes
 *   with the session: so neither the web nor a script on it ever sees a token.
 * - **Only the signed token is accepted** (`requireSignature`, auth.ts): see there.
 *
 * And the two-factor step, which Better Auth keeps in a short-lived `two_factor` cookie, travels
 * in a header of ours (`TWO_FACTOR_HEADER`) for the app (`nativeTwoFactor`).
 */
import { TWO_FACTOR_HEADER } from '@klang/shared';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { parseSetCookieHeader, setRequestCookie } from 'better-auth/cookies';
import type { FastifyRequest } from 'fastify';

/** Better Auth's two-factor cookie (its `twoFactor` plugin), before the prefixes. */
const TWO_FACTOR_COOKIE = 'two_factor';

/** The sign-ins that can answer "now the code" (`twoFactorRedirect`). */
const SIGN_IN_PATHS: ReadonlySet<string> = new Set(['/sign-in/email', '/sign-in/username']);

/**
 * Whether a request can't come from a browser: no `Origin`, no `Sec-Fetch-Site` and no cookies.
 * Only those get the session token and the two-factor challenge in a header (routes/auth.ts).
 */
export function isNativeRequest(request: FastifyRequest): boolean {
  return (
    request.headers.origin === undefined &&
    request.headers['sec-fetch-site'] === undefined &&
    request.headers.cookie === undefined
  );
}

/** A hook's request headers: the real request's, or the ones `auth.api.*` was given. */
function incomingHeaders(context: {
  readonly request?: unknown;
  readonly headers?: Headers | undefined;
}): Headers | undefined {
  const request = context.request as { readonly headers: Headers } | undefined;
  return request?.headers ?? context.headers;
}

/**
 * The two-factor step without a cookie jar.
 *
 * With 2FA on, the password sign-in opens no session: it answers `twoFactorRedirect` and leaves
 * the challenge in a signed `two_factor` cookie, which the code's verification reads. The app
 * keeps no cookies, and sending it one by hand wouldn't do: a request with a cookie and without
 * `Origin` is refused by Better Auth's CSRF check, rightly. So:
 *
 * - **after** a sign-in that leaves the challenge, its value (signed, as in the cookie) also goes
 *   in `TWO_FACTOR_HEADER`; the bridge only lets it out to a native request (`isNativeRequest`);
 * - **before** a `/two-factor/*` route, a request **without cookies** that brings that header
 *   gets it as the `two_factor` cookie, only inside Better Auth (like the `bearer` plugin does
 *   with the session). Better Auth's CSRF check looks at the real request, which carries no
 *   cookie: there's nothing a browser could send on its own, and CORS doesn't allow the header.
 *
 * The challenge is the same one as the web's: signed, ten minutes, its attempts and the account's
 * lockout are Better Auth's, and our `two-factor` bucket still counts (server.ts).
 */
export function nativeTwoFactor(): BetterAuthPlugin {
  return {
    id: 'klang-native-two-factor',
    hooks: {
      before: [
        {
          matcher: (context) =>
            context.path?.startsWith('/two-factor/') === true &&
            incomingHeaders(context)?.has(TWO_FACTOR_HEADER) === true,
          handler: createAuthMiddleware((ctx) => {
            const incoming = incomingHeaders(ctx);
            if (incoming === undefined || incoming.has('cookie')) return Promise.resolve(undefined);
            const challenge = incoming.get(TWO_FACTOR_HEADER)?.trim();
            if (challenge === undefined || challenge === '') return Promise.resolve(undefined);
            const headers = new Headers(incoming);
            setRequestCookie(
              headers,
              ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name,
              challenge,
            );
            return Promise.resolve({ context: { headers } });
          }),
        },
      ],
      after: [
        {
          matcher: (context) => SIGN_IN_PATHS.has(context.path ?? ''),
          handler: createAuthMiddleware((ctx) => {
            const setCookie = ctx.context.responseHeaders?.get('set-cookie');
            if (setCookie === null || setCookie === undefined) return Promise.resolve();
            const cookie = parseSetCookieHeader(setCookie).get(
              ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name,
            );
            if (cookie !== undefined && cookie.value !== '' && cookie['max-age'] !== 0) {
              ctx.setHeader(TWO_FACTOR_HEADER, cookie.value);
            }
            return Promise.resolve();
          }),
        },
      ],
    },
  };
}

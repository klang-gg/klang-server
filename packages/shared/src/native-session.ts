/**
 * The session of the native apps (the mobile one, docs/19 §5): a bearer token instead of the
 * HttpOnly cookie the web uses. Shared by the API (which hands them out) and the mobile client
 * (which keeps and sends them).
 */

/**
 * Response header that carries the session token when signing in, signing up or passing the
 * two-factor code. The app keeps it and sends it back as `Authorization: Bearer <token>`. It's
 * Better Auth's `bearer` plugin's name; the API only sends it to requests without `Origin` and
 * without cookies, never to a browser.
 */
export const SESSION_TOKEN_HEADER = 'set-auth-token';

/**
 * The pending two-factor challenge, without a cookie jar: the sign-in that asks for the code
 * returns it in this header, and the code's verification (`/two-factor/verify-totp`,
 * `/two-factor/verify-backup-code`) sends it back in the same header. It's the value of Better
 * Auth's `two_factor` cookie, which the web keeps in the browser.
 */
export const TWO_FACTOR_HEADER = 'x-klang-two-factor';

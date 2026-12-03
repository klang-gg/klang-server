/**
 * What's stripped from an event before sending it to Sentry (docs/01, observability).
 *
 * Sentry is for knowing **what** fails, not for reading people: no message content, emails,
 * passwords, cookies or IPs. The API, the gateway, the web, the panel and the desktop app
 * use it in their `beforeSend`, so it lives here and not copied in five places.
 *
 * The types are structural on purpose (this package doesn't depend on Sentry): they only
 * describe what's touched.
 */

/** An email anywhere in a text. */
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/** The headers that are let through: none carries credentials or personal data. */
const SAFE_HEADERS = new Set(['content-type', 'content-length', 'user-agent', 'accept']);

/**
 * What the SDK can collect on its own (`dataCollection`): the minimum. No personal data, no
 * cookies, no bodies, no queries, no stack local variables (one can be a message's text).
 * It's the first barrier; `scrubEvent`, the second.
 */
export function minimalDataCollection() {
  return {
    userInfo: false,
    cookies: false,
    httpHeaders: { request: { allow: [...SAFE_HEADERS] }, response: false },
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  };
}

export function redactEmails(text: string): string {
  return text.replace(EMAIL, '[correo]');
}

/** A URL without the query or the fragment: searches and tokens go there. */
export function stripQuery(url: string): string {
  return redactUrlTokens(url.split(/[?#]/)[0] ?? url);
}

/** Better Auth's routes that carry a one-time token in the path (`/reset-password/<token>`). */
const TOKEN_IN_PATH = /(\/reset-password\/|\/verify-email\/|\/magic-link\/)[^/?#]+/g;
/** Query parameters that carry a one-time token or code (`verify-email?token=…`). */
const TOKEN_IN_QUERY = /([?&](?:token|code|otp|ticket)=)[^&#]*/gi;
/**
 * An incoming webhook's URL (`/api/webhooks/<id>/<token>…`, docs/02, and the aliases bots use,
 * `/api/v10/webhooks/…` and `/api/v9/webhooks/…`, 0.0.25): its token is its only authorization
 * and it doesn't expire, so it never reaches a log or Sentry. Case-insensitive and with any
 * number of slashes, the way a router may still reach it.
 */
const WEBHOOK_TOKEN_IN_PATH = /(\/api\/+(?:v\d+\/+)?webhooks\/+[^/?#]*\/+)[^/?#]+/gi;

/**
 * A URL without its one-time tokens, for the logs (docs/09, the 0.0.22 review): the link to
 * reset a password or verify an email went into the API's logs whole, and whoever read them
 * could use it within its hour.
 */
export function redactUrlTokens(url: string): string {
  return url
    .replace(TOKEN_IN_PATH, '$1[redacted]')
    .replace(WEBHOOK_TOKEN_IN_PATH, '$1***')
    .replace(TOKEN_IN_QUERY, '$1[redacted]');
}

interface SentryException {
  value?: string | undefined;
}

interface Breadcrumb {
  category?: string | undefined;
  message?: string | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface ScrubbableEvent {
  message?: string | undefined;
  user?: { id?: string | number | undefined } | undefined;
  request?:
    | {
        url?: string | undefined;
        data?: unknown;
        cookies?: unknown;
        query_string?: unknown;
        headers?: Record<string, string> | undefined;
      }
    | undefined;
  exception?: { values?: SentryException[] | undefined } | undefined;
  breadcrumbs?: Breadcrumb[] | undefined;
  extra?: Record<string, unknown> | undefined;
}

/**
 * A breadcrumb, or null to drop it.
 *
 * Out go the console ones (logs carry everything) and the typing ones (`ui.input`);
 * requests lose their query (the GIF search goes there) and everything, the emails.
 */
export function scrubBreadcrumb<T extends Breadcrumb>(crumb: T): T | null {
  if (crumb.category === 'console' || crumb.category === 'ui.input') return null;
  if (crumb.message !== undefined) crumb.message = redactEmails(crumb.message);
  const url = crumb.data?.['url'];
  if (crumb.data && typeof url === 'string') crumb.data['url'] = stripQuery(url);
  return crumb;
}

export function scrubEvent<T extends ScrubbableEvent>(event: T): T {
  // Of the person, only their id (a snowflake): enough to know how many are affected.
  if (event.user) {
    event.user = event.user.id === undefined ? {} : { id: event.user.id };
  }

  if (event.request) {
    // The body is what's sent: messages, passwords, emails.
    delete event.request.data;
    delete event.request.cookies;
    delete event.request.query_string;
    if (event.request.url !== undefined) event.request.url = stripQuery(event.request.url);
    if (event.request.headers) {
      event.request.headers = Object.fromEntries(
        Object.entries(event.request.headers).filter(([name]) =>
          SAFE_HEADERS.has(name.toLowerCase()),
        ),
      );
    }
  }

  if (event.message !== undefined) event.message = redactEmails(event.message);
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined) exception.value = redactEmails(exception.value);
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.flatMap((crumb) => scrubBreadcrumb(crumb) ?? []);
  }

  // Whatever is hung by hand in `extra` isn't sent: nobody reviews what ends up there.
  delete event.extra;

  return event;
}

/**
 * Where you go back to after signing in.
 *
 * Without a session, a private route (`/messages`, `/servers/…`, `/subscription`…) leads to
 * `/auth/login?redirect=<the route>`, and when signing in or registering you go back there. As
 * the `redirect` arrives in the URL, anyone can send a link with whatever they want: only a
 * route of the app itself is valid. No `//other.com` (the browser reads it as another domain),
 * `/\other.com` (some browsers flip the slash), a URL with a scheme or control characters.
 * What doesn't pass is ignored and you land on the home page.
 */

/** The routes seen without a session. All the others ask you to sign in. */
export function isPublicRoute(pathname: string): boolean {
  return (
    pathname === '/' ||
    /^\/(?:auth|legal)(?:\/|$)/.test(pathname) ||
    /^\/invite\/[^/]+\/?$/.test(pathname) ||
    // Discovery is seen without an account (docs/00): joining does ask for one, and leads to sign-in.
    /^\/discover\/?$/.test(pathname)
  );
}

/**
 * The `redirect` if it's an internal route it makes sense to go back to; if not, `null`.
 * Going back to the sign-in itself (`/auth/…`) doesn't: it would go round in circles.
 */
export function safeRedirect(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  // Tabs and line breaks are removed by the browser when resolving: `/\t/other.com` would end
  // up being `//other.com`.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  // The real check: resolved against any origin, it stays on it.
  const url = new URL(value, 'https://klang.invalid');
  if (url.origin !== 'https://klang.invalid') return null;
  if (/^\/auth(?:\/|$)/.test(url.pathname)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

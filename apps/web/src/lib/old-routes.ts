/**
 * The old addresses, in Spanish, and where they lead now.
 *
 * The web's URLs moved to English (`/entrar` → `/auth/login`, `/mensajes` → `/messages`…), but
 * there are old links alive: invites pasted on other websites, password-reset or email-change
 * emails already sent, half-done Polar payments that come back to `/suscripcion?hecho=…` and
 * bookmarks. Those links are rewritten here to the new form, keeping the query and the hash.
 *
 * It's applied in two places: at startup (`main.tsx`, before the router reads the address)
 * and in the router's old routes, in case one is navigated to from inside the app (an old link
 * in a message).
 *
 * **It can be removed later.** The emails expire in hours and half-done payments in minutes;
 * what lasts are the invites that don't expire (`maxAgeSeconds: 0`), which can stay pasted
 * anywhere. Before deleting this, check the logs to see whether visits to `/invitacion/` still
 * arrive; the others can be removed much sooner. When removing it: this file, its tests, the
 * old routes in `router.tsx`, the call in `main.tsx` and the old form of `findInviteCodes`
 * (@klang/shared).
 */

/** The ones that are a fixed address. */
const FIXED: Readonly<Record<string, string>> = {
  '/entrar': '/auth/login',
  '/registro': '/auth/register',
  '/recuperar': '/auth/forgot-password',
  '/restablecer': '/auth/reset-password',
  '/mensajes': '/messages',
  '/ajustes': '/settings',
  '/perfil': '/settings/profile',
  '/suscripcion': '/subscription',
  '/privacidad': '/legal/privacy',
  '/terminos': '/legal/terms',
};

/** The ones that carry a parameter (or two): the prefix changes and the rest stays. */
const WITH_PARAMETERS: readonly (readonly [RegExp, string])[] = [
  [/^\/mensajes\/([^/]+)$/, '/messages/$1'],
  [/^\/servidores\/([^/]+)$/, '/servers/$1'],
  [/^\/servidores\/([^/]+)\/([^/]+)$/, '/servers/$1/$2'],
  [/^\/invitacion\/([^/]+)$/, '/invite/$1'],
];

/** The query parameters that also changed name, by new address. */
const RENAMED_QUERY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // The return from Polar: `hecho` was the checkout id, `servidor` the server's.
  '/subscription': { hecho: 'checkout_id', servidor: 'server' },
};

/** The old addresses, as router routes (to declare them in `router.tsx`). */
export const OLD_ROUTES = [
  ...Object.keys(FIXED),
  '/mensajes/$channelId',
  '/servidores/$guildId',
  '/servidores/$guildId/$channelId',
  '/invitacion/$code',
] as const;

export interface Address {
  readonly pathname: string;
  /** With its `?` in front, or empty, like `location.search`. */
  readonly search: string;
  /** With its `#` in front, or empty, like `location.hash`. */
  readonly hash: string;
}

/**
 * The new address of an old one (`/mensajes/1?x=2#y` → `/messages/1?x=2#y`); null if it isn't
 * an old address.
 */
export function newAddress({ pathname, search, hash }: Address): string | null {
  // With or without a trailing slash, it's the same.
  const route = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  let next = FIXED[route] ?? null;
  for (const [pattern, target] of WITH_PARAMETERS) {
    if (next !== null) break;
    if (pattern.test(route)) next = route.replace(pattern, target);
  }
  if (next === null) return null;

  let query = search;
  const rename = RENAMED_QUERY[next];
  if (rename && search !== '') {
    const before = new URLSearchParams(search);
    const after = new URLSearchParams();
    for (const [key, value] of before) after.append(rename[key] ?? key, value);
    const text = after.toString();
    query = text === '' ? '' : `?${text}`;
  }
  return `${next}${query}${hash}`;
}

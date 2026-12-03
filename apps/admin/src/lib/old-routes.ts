/**
 * The panel's old addresses, in Spanish up to 0.0.20, and where they lead now (docs/17, the
 * values): `/usuarios?filtro=conectados` → `/users?filter=online`. Bookmarks and links pasted
 * by the staff keep working: the address is rewritten at startup (`main.tsx`), before the
 * router reads it, keeping the query and the hash.
 *
 * It can be removed once nobody has those bookmarks left (and with it, its test and its call).
 */
/** The ones that are a fixed address. */
const FIXED: Readonly<Record<string, string>> = {
  '/entrar': '/sign-in',
  '/verificacion': '/two-factor',
  '/reportes': '/reports',
  '/usuarios': '/users',
  '/servidores': '/servers',
  '/equipo': '/staff',
  '/negocio': '/business',
  '/registro': '/audit-log',
  '/juegos': '/games',
  '/suscripciones': '/subscriptions',
};

/** The ones that carry an id: the prefix changes and the id stays. */
const WITH_ID: readonly (readonly [RegExp, string])[] = [
  [/^\/reportes\/([^/]+)$/, '/reports/$1'],
  [/^\/usuarios\/([^/]+)$/, '/users/$1'],
  [/^\/servidores\/([^/]+)$/, '/servers/$1'],
  [/^\/conversaciones\/([^/]+)$/, '/conversations/$1'],
  [/^\/juegos\/([^/]+)$/, '/games/$1'],
  [/^\/suscripciones\/([^/]+)$/, '/subscriptions/$1'],
];

/** The query parameters, by their old name. */
const PARAMETERS: Readonly<Record<string, string>> = {
  filtro: 'filter',
  tipo: 'type',
  producto: 'product',
  estado: 'status',
  vista: 'view',
  todos: 'all',
  descubrir: 'discovery',
  usuario: 'user',
  reporte: 'report',
};

const GAME_FILTERS: Readonly<Record<string, string>> = {
  'con-portada': 'with-cover',
  'sin-portada': 'without-cover',
  'sin-mirar': 'unreviewed',
  equipo: 'staff',
  ocultos: 'hidden',
};

const USER_FILTERS: Readonly<Record<string, string>> = {
  conectados: 'online',
  voz: 'voice',
  sancionados: 'sanctioned',
  modificados: 'modified',
};

/**
 * The values that also changed, by section and new parameter. A page with an id carries its
 * list's filters too (to go back to it): `/usuarios/1?filtro=conectados`.
 */
function newValue(address: string, parameter: string, value: string): string {
  const path = `/${address.split('/')[1] ?? ''}`;
  if (path === '/users' && parameter === 'filter') return USER_FILTERS[value] ?? value;
  if (path === '/games' && parameter === 'filter') return GAME_FILTERS[value] ?? value;
  if (path === '/subscriptions' && parameter === 'type')
    return value === 'servidor' ? 'server' : value;
  if (path === '/subscriptions' && parameter === 'view')
    return value === 'regalos' ? 'gifts' : value;
  return value;
}

export interface Address {
  readonly pathname: string;
  /** With its `?` in front, or empty, like `location.search`. */
  readonly search: string;
  /** With its `#` in front, or empty, like `location.hash`. */
  readonly hash: string;
}

/** The new address of an old one; null if it isn't an old address. */
export function newAddress({ pathname, search, hash }: Address): string | null {
  // With or without a trailing slash, it's the same.
  const route = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  let next = FIXED[route] ?? null;
  for (const [pattern, target] of WITH_ID) {
    if (next !== null) break;
    if (pattern.test(route)) next = route.replace(pattern, target);
  }
  if (next === null) return null;

  const old = new URLSearchParams(search);
  const query = new URLSearchParams();
  for (const [name, value] of old) {
    const parameter = PARAMETERS[name] ?? name;
    query.append(parameter, newValue(next, parameter, value));
  }
  const text = query.toString();
  return `${next}${text === '' ? '' : `?${text}`}${hash}`;
}

/** At startup: if the address is an old one, it's replaced (without a new history entry). */
export function rewriteOldAddress(): void {
  const next = newAddress(window.location);
  if (next !== null) window.history.replaceState(window.history.state, '', next);
}

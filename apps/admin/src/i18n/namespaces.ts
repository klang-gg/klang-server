/**
 * The panel's translation namespaces: one JSON per namespace and per language
 * (`locales/<language>/`). Each one is a part of the panel, so whoever translates or changes
 * texts knows where to look. If one is added, it goes here, in each language's `index.ts` and
 * as a file in each one.
 */
export const NAMESPACES = [
  /** What shows up everywhere: the frame, the navigation, lists, presence, the language. */
  'common',
  /** Signing in and setting up two-factor authentication. */
  'auth',
  /** API errors by their code, and what the API explains in `details`. */
  'errors',
  /** The reports inbox, a report, sanctions, removing content and reading conversations. */
  'reports',
  /** Users, a user's page, the staff and the staff audit log. */
  'users',
  /** Servers, a server's page and Discovery. */
  'servers',
  /** Business, subscriptions, payments and refunds, gifted plans, the Overture Pass and the beta. */
  'billing',
  /** The games catalogue and a game's page. */
  'games',
  /**
   * The staff's decisions (0.0.22): the reason catalog, deciding and its notice, internal notes,
   * closing a report, relationships, sessions, the audit log's filters and the global banner.
   */
  'decisions',
  /** Bots (0.0.25): Developers (beta), an application and suspending it, a bot's account. */
  'bots',
] as const;

export type Namespace = (typeof NAMESPACES)[number];

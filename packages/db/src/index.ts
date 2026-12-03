export * from './client.js';
export * as schema from './schema/index.js';
export * from './partitions.js';
export * from './search-indexes.js';
export * from './thread-indexes.js';
export * from './threads.js';
export * from './permissions.js';
export * from './server-scope.js';
export * from './servers.js';
export * from './recent-games.js';
export * from './relationships.js';
export * from './voice-state.js';

/**
 * The query operators are re-exported from here on purpose.
 *
 * If each app imported `drizzle-orm` on its own, pnpm could resolve more than one copy
 * (better-auth, for instance, pulls kysely in as a peer and that changes drizzle's peer set).
 * Two copies mean two sets of incompatible classes and unreadable type errors. With a single
 * entry point, that doesn't happen.
 */
export {
  and,
  arrayContains,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
export type { SQL } from 'drizzle-orm';
export * from './platform-moderation.js';
export * from './application-owners.js';
export * from './subscriptions.js';

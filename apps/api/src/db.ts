import { createDatabase } from '@klang/db';

import { env } from './env.js';
import { countQuery } from './timing.js';

/**
 * How long each connection lives (Klang 0.0.31): a day, not postgres.js's 30-60 minutes.
 *
 * postgres.js prepares each statement the first time on each connection with an extra round trip,
 * and opening a connection is 4-6 more. Recycled every half hour, in the quiet hours most
 * requests found their connection new or their statements cold (docs/01, "La 0.0.31: los pools
 * de la API y del gateway de bots"). Not for good, as the gateways' (`maxLifetime: null`): the
 * API sends hundreds of different statements (and `inArray` makes one per list length), and
 * postgres.js keeps every one it prepared on each connection, as does Postgres on its side when
 * there's no PgBouncer in between (a self-hosted install). A day bounds that, and a recycle a
 * day costs one cold request per connection.
 */
const MAX_LIFETIME_SECONDS = 24 * 60 * 60;

/**
 * The API's pool. One per process: in production PgBouncer does the multiplexing, not
 * us (see the note on `createDatabase`). Each statement counts in the timing of the
 * request that issues it (`Server-Timing`, timing.ts).
 */
export const { db, sql } = createDatabase(env.DATABASE_URL, {
  prepare: env.DATABASE_PREPARE,
  onQuery: countQuery,
  maxLifetime: MAX_LIFETIME_SECONDS,
});

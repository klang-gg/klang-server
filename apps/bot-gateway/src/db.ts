/**
 * The bot gateway's Postgres connection. A small pool, as the people's gateway's: it queries on
 * `IDENTIFY` and `RESUME`, on each `GUILD_CREATE` and when a view is rebuilt, never per event.
 *
 * Its connections are kept for good (`maxLifetime: null`, Klang 0.0.31), as the people's
 * gateway's since 0.0.30: postgres.js prepares each statement the first time on each connection
 * with an extra round trip, and a bot identifies rarely, so with the connections recycled every
 * 30-60 minutes (its default) almost every `IDENTIFY` found them cold (docs/01, "La 0.0.31: los
 * pools de la API y del gateway de bots").
 */
import { createDatabase } from '@klang/db';

import { env } from './env.js';

export const { db } = createDatabase(env.DATABASE_URL, {
  max: 4,
  prepare: env.DATABASE_PREPARE,
  maxLifetime: null,
});

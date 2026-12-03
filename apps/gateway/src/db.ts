/**
 * The gateway's Postgres connection.
 *
 * Just one for the whole process. The gateway queries little —the READY on connect and
 * the permissions that aren't cached— so the pool is small on purpose: what must not
 * happen is the fanout waiting for a free connection.
 *
 * Its connections are kept for good (`maxLifetime: null`, Klang 0.0.30) and warmed at startup
 * (`warm-up.ts`): postgres.js prepares each statement the first time on each connection with an
 * extra round trip, and recycling them every 30-60 minutes (its default) kept the READY cold in
 * production (docs/01, "Medir el READY", 0.0.30).
 */
import { createDatabase } from '@klang/db';

import { env } from './env.js';

export const database = createDatabase(env.DATABASE_URL, {
  max: 4,
  prepare: env.DATABASE_PREPARE,
  maxLifetime: null,
});

export const { db } = database;

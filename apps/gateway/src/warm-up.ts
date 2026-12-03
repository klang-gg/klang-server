/**
 * The pool, warm before the first socket (Klang 0.0.30; docs/01, "Medir el READY").
 *
 * postgres.js prepares a statement the first time it goes through each connection, and that
 * time it pays a round trip more (`Parse` + `Describe`, then `Bind` + `Execute`), during which the
 * connection takes nothing else. In production (one IDENTIFY every few minutes, connections
 * recycled every 30-60 minutes) the pool was rarely warm: the account check took two round trips
 * instead of one half the time, and the READY's queries 40 to 260 ms instead of ~20.
 *
 * At startup, every statement of an IDENTIFY and a RESUME runs once on each connection (for an
 * id nobody has: they find nothing), and the connections are kept for good (`db.ts`). The cost is
 * paid once per process, before it listens: ~2 round trips per statement, the connections at
 * the same time (~0.9 s with Postgres 16 ms away).
 */
import { warmConnections, type Database } from '@klang/db';
import { NO_STOPWATCH, guildIdsOf } from '@klang/gateway-core';

import { accountDenial } from './account-check.js';
import { friendsOf, guildPathsOf } from './announce.js';
import { database } from './db.js';
import { logger } from './logger.js';
import { preferencesOf } from './preferences.js';
import { buildReady } from './ready.js';

/** No account has it (snowflakes are far above): every query runs and finds nothing. */
const NOBODY = 0n;

/**
 * Every statement an IDENTIFY and a RESUME send to Postgres, once, through `db`: the account,
 * the guilds, the preferences, the READY and the presence announcement that follows it. The same
 * functions as the handshakes, so a query added to them is warmed without touching this
 * (`warm-up.test.ts` checks that a real READY prepares nothing new afterwards).
 */
export async function handshakeStatements(db: Database): Promise<void> {
  await Promise.all([
    accountDenial(NOBODY, '0', new Date(), db),
    guildIdsOf(db, NOBODY),
    preferencesOf(NOBODY, db),
    buildReady(NOBODY, '', NO_STOPWATCH, db),
    guildPathsOf(NOBODY, db),
    friendsOf(NOBODY, db),
  ]);
}

/** Warms every connection of the gateway's pool; logs how long it took. */
export async function warmPool(): Promise<void> {
  // Without prepared statements (`DATABASE_PREPARE=false`) nothing would stay warm.
  if (!database.prepared) return;
  const start = performance.now();
  await warmConnections(database, handshakeStatements);
  logger.info(
    { ms: Math.round(performance.now() - start), connections: database.sql.options.max },
    'database pool warm',
  );
}

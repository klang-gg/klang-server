/**
 * Modified clients (docs/02, modified clients; October 2026, migration 0053): accounts
 * whose app has been seen modified (a tampered `app.asar` that fakes Pro, for example), and
 * when. It's security and anti-fraud: it's recorded and the app warns, nothing more; it
 * neither blocks nor sanctions anything.
 *
 * One row per account, overwritten every time it's seen again: it isn't a log of every time,
 * only the first, the last and the last one's signals.
 */
import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const modifiedClients = pgTable(
  'modified_clients',
  {
    userId: snowflake()
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * The last time's signals, from the closed list `MODIFIED_CLIENT_SIGNALS`
     * (@klang/shared): the API accepts no others.
     */
    signals: text().array().notNull(),
    firstSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * The API writes it from JavaScript (milliseconds) and not with `now()` (microseconds):
     * the panel list cursor carries it in milliseconds, and with more precision in the database
     * it would skip rows when paginating.
     */
    lastSeenAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The panel list: from the most recent last time to the oldest, by cursor.
    index('modified_clients_last_seen_idx').on(table.lastSeenAt.desc(), table.userId.desc()),
    check('modified_clients_signals_not_empty', sql`cardinality(${table.signals}) > 0`),
  ],
);

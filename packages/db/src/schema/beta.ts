/**
 * The closed beta (phase 9, docs/02): the codes an account can be created with while
 * `BETA_CLOSED` is set. The staff generates them from the panel or the command line.
 */
import { integer, pgTable, text, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';

export const betaInvites = pgTable(
  'beta_invites',
  {
    id: snowflake().primaryKey(),
    /** What's typed when signing up. Uppercase from an unambiguous alphabet. */
    code: varchar({ length: 16 }).notNull(),
    /** Who or what it was made for ("the podcast people"). Only the staff sees it. */
    note: text(),
    maxUses: integer().notNull().default(1),
    uses: integer().notNull().default(0),
    /** NULL = doesn't expire. */
    expiresAt: timestamp({ withTimezone: true }),
    /** Which staff member created it; NULL if it came from the command line. */
    createdBy: snowflake(),
    revokedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // The panel list goes by `id` (the primary key), newest first.
  (table) => [uniqueIndex('beta_invites_code_key').on(table.code)],
);

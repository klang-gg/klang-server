/**
 * Personal notes (docs/02, `user_notes`; October 2026): what each person jots down about
 * another, as in Discord. Only its writer sees it.
 *
 * The PK `(owner_id, target_id)` is the only index: the note is read through it when opening a
 * profile, and the export scans its `owner_id` prefix. No row means no note: an empty one
 * isn't stored, it's deleted.
 */
import { sql } from 'drizzle-orm';
import { check, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const userNotes = pgTable(
  'user_notes',
  {
    /** Who writes it, and the only one who reads it. */
    ownerId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Who it's about. It can be oneself, as in Discord. */
    targetId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Already trimmed: 1 to 256 characters (`NOTE_MAX_LENGTH` in @klang/shared). */
    note: text().notNull(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.targetId] }),
    check('user_notes_note_length', sql`char_length(${table.note}) BETWEEN 1 AND 256`),
  ],
);

/**
 * Saved GIFs (docs/02, `gif_favorites`; docs/00, October 2026).
 *
 * Each row carries just enough to paint the GIF and send it without asking KLIPY again: its
 * URLs (the clip, the small one and its still image), its dimensions (to reserve the space)
 * and its title (the name a screen reader reads). 500 at most per person, as in Discord.
 */
import { sql } from 'drizzle-orm';
import { index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const gifFavorites = pgTable(
  'gif_favorites',
  {
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The KLIPY id: saving the same GIF twice doesn't make two rows. */
    gifId: text().notNull(),
    title: text().notNull().default(''),
    /** The clip that's sent (medium-size MP4, KLIPY `https`). */
    url: text().notNull(),
    /** The small clip shown in the picker. */
    preview: text().notNull(),
    /** Its still image (a few KB): it shows right away, while the clip arrives. */
    poster: text().notNull(),
    width: integer().notNull(),
    height: integer().notNull(),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.gifId] }),
    // The list, newest first.
    index('gif_favorites_user_id_created_at_idx').on(table.userId, table.createdAt.desc()),
  ],
);

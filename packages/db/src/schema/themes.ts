/**
 * Appearance themes (docs/02, themes; docs/00, October 2026).
 *
 * A theme is data (`data`, validated with `themeDataSchema` from @klang/shared), never CSS.
 * They're created by whoever has Plus or Pro; once published, anyone sees it through its link
 * and in the gallery, and installs it. Our eight aren't here: they're code (`KLANG_THEMES`),
 * and in the settings they go by their id (`user_settings.theme_preset`).
 */
import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const themes = pgTable(
  'themes',
  {
    id: snowflake().primaryKey(),
    /** Who made it. When their account is deleted their themes go, and the installs with them. */
    ownerId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    /** `ThemeData`: colours, gradient and background image. */
    data: jsonb().notNull(),
    /** When it was published; NULL, private (only its owner and whoever already had it see it). */
    publishedAt: timestamp({ withTimezone: true }),
    /** How many have it installed. Kept up to date on install and removal. */
    installCount: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Yours, newest first.
    index('themes_owner_id_id_idx').on(table.ownerId, table.id.desc()),
    // The gallery: only the published ones, by id cursor.
    index('themes_published_id_idx')
      .on(table.id.desc())
      .where(sql`${table.publishedAt} IS NOT NULL`),
  ],
);

/** The themes by others each person has installed. */
export const themeInstalls = pgTable(
  'theme_installs',
  {
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    themeId: snowflake()
      .notNull()
      .references(() => themes.id, { onDelete: 'cascade' }),
    installedAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    // The PK serves "my installed ones" (by `user_id`) and prevents installing twice.
    primaryKey({ columns: [table.userId, table.themeId] }),
    // The cascade delete from `themes` and "does anyone have it?".
    index('theme_installs_theme_id_idx').on(table.themeId),
  ],
);

/**
 * Games (October 2026): the catalogue of the detected ones and the ones each person adds by
 * hand (docs/02, games).
 *
 * What someone is playing **now** isn't here: it's presence, it lives in Valkey and goes away
 * with the last session (docs/03).
 */
import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

/** A catalogue executable, already normalised (lowercase and `/`). */
export interface StoredExecutable {
  /** The name, or the end of its path: `valorant.exe`, `win64/valorant-win64-shipping.exe`. */
  readonly name: string;
  readonly os: 'win32' | 'darwin' | 'linux';
}

export const games = pgTable(
  'games',
  {
    id: snowflake().primaryKey(),
    /**
     * The application id in Discord's public list, where the catalogue comes from for now.
     * Null in the ones that don't come from there (a list of our own, some day).
     */
    discordId: snowflake(),
    name: text().notNull(),
    /** Other names it's known by. Not used for detecting. */
    aliases: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    executables: jsonb().$type<StoredExecutable[]>().notNull(),
    /** The last time the sweep saw it in the list: what isn't seen gets deleted. */
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * The Steam application id, if Discord's list carries it (`third_party_skus`). Only used
     * to match it with IGDB when IGDB doesn't know the Discord id.
     */
    steamAppId: integer(),
    /** The game in IGDB, if it has been matched (migration 0020). */
    igdbId: integer(),
    /** The `image_id` of its cover in IGDB: the URL comes from it (docs/02, game covers). */
    igdbCover: text(),
    /** When it was last checked in IGDB, found or not: so as not to repeat. */
    igdbCheckedAt: timestamp({ withTimezone: true }),
    /**
     * What the staff sets by hand from the panel (migration 0021, docs/02). With
     * `edited_by_staff_at`, the sweep doesn't overwrite the name, the aliases or the
     * executables; with `cover_by_staff_at`, it doesn't match the cover again (it only renews
     * it by its id). Whatever has any of the three marks isn't deleted by the sweep even if
     * Discord removes it from its list.
     */
    editedByStaffAt: timestamp({ withTimezone: true }),
    coverByStaffAt: timestamp({ withTimezone: true }),
    /** Hidden by the staff: out of the desktop catalogue, so it isn't detected. */
    hiddenAt: timestamp({ withTimezone: true }),
  },
  (table) => [uniqueIndex('games_discord_id_key').on(table.discordId)],
);

/**
 * The games someone adds by hand from Settings › Games, or the name they give a catalogue one.
 * One per executable and person; detection looks at them before the catalogue.
 */
export const userGames = pgTable(
  'user_games',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    /** The process name, lowercase and without a path: `minecraft.exe`. */
    executable: text().notNull(),
    /** If it's a catalogue one with another name. If the catalogue removes it, it stays as own. */
    gameId: snowflake().references(() => games.id, { onDelete: 'set null' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * The ones not from the catalogue (`game_id` null) are looked up in IGDB by name when
     * saved (migration 0020). Catalogue ones use the cover from `games`.
     */
    igdbId: integer(),
    igdbCover: text(),
    igdbCheckedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    // A person's ones (the list, by its prefix) and without repeating an executable.
    uniqueIndex('user_games_user_executable_key').on(table.userId, table.executable),
    // When a catalogue game is deleted, `set null` looks up whom to change it for.
    index('user_games_game_idx')
      .on(table.gameId)
      .where(sql`${table.gameId} IS NOT NULL`),
    // Own ones (no `game_id`) by when they were checked in IGDB: the sweep picks the due ones
    // without scanning the table.
    index('user_games_igdb_pending_idx')
      .on(table.igdbCheckedAt)
      .where(sql`${table.gameId} IS NULL`),
  ],
);

/**
 * What each person has played (docs/02, `user_recent_games`, migration 0028): one row per
 * person and game with **when** the last session that counted ended, never how long it
 * lasted. The gateway writes it when a session of at least a few minutes ends; the profile
 * reads it.
 *
 * A game is identified as in the presence: by `game_id` if it's from the catalogue and by its
 * name if it's an own one. Hence two partial unique indexes, which are also the upsert target.
 */
export const userRecentGames = pgTable(
  'user_recent_games',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The catalogue one, if it is. If the catalogue removes it, the row goes with it. */
    gameId: snowflake().references(() => games.id, { onDelete: 'cascade' }),
    /** The name that was shown (theirs, if they gave a catalogue one another name). */
    name: text().notNull(),
    /** The cover the presence carried; only counts for own ones (`game_id` null). */
    cover: text(),
    lastPlayedAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('user_recent_games_user_game_key')
      .on(table.userId, table.gameId)
      .where(sql`${table.gameId} IS NOT NULL`),
    uniqueIndex('user_recent_games_user_name_key')
      .on(table.userId, table.name)
      .where(sql`${table.gameId} IS NULL`),
    // Someone's ones, most recent first (the profile and the row cap).
    index('user_recent_games_user_played_idx').on(table.userId, table.lastPlayedAt.desc()),
    // The sweep of the expired ones (older than 90 days), without scanning the table.
    index('user_recent_games_played_idx').on(table.lastPlayedAt),
  ],
);

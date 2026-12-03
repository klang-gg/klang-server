/**
 * What each person has played (docs/02, `user_recent_games`): recording it when a session ends
 * and reading it for the profile.
 *
 * The gateway writes it (it's the one that sees sessions end) and the API reads it; it lives
 * here so both have the same idea of the cap, the expiry and how a game is identified. The API
 * tests also use it for seeding.
 */
import {
  RECENT_GAMES_DAYS,
  RECENT_GAMES_SHOWN,
  RECENT_GAMES_STORED,
  generate,
  type RecentGame,
} from '@klang/shared';
import { and, desc, eq, gt, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';

import type { Database } from './client.js';

import { schema } from './index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Since when what's stored is valid: older stuff isn't even shown. */
export function recentGamesCutoff(now = Date.now()): Date {
  return new Date(now - RECENT_GAMES_DAYS * DAY_MS);
}

export interface FinishedGameSession {
  readonly userId: bigint;
  /** The catalogue game, or null if it's an own one (then the name counts). */
  readonly gameId: string | null;
  readonly name: string;
  /** The cover the presence carried (only used for own ones). */
  readonly cover: string | null;
  /** When it ended. */
  readonly endedAt: Date;
}

/**
 * Records that someone has played something, if their settings allow it, and returns whether
 * it recorded it. The caller has already decided the session counts (`sessionCounts`).
 *
 * In a transaction: the current settings ("Show what you’re playing" and "Show what you’ve
 * played", both on), the upsert by (person, game) with the latest time (`GREATEST`: a
 * connection that arrives late doesn't push it back) and the row cap, which deletes that
 * person's oldest and expired ones. All through their indexes.
 */
export async function recordRecentGame(
  db: Database,
  session: FinishedGameSession,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [settings] = await tx
      .select({
        showActivity: schema.userSettings.showActivity,
        showRecentGames: schema.userSettings.showRecentGames,
      })
      .from(schema.userSettings)
      .where(eq(schema.userSettings.userId, session.userId))
      .limit(1);
    // Without a settings row there's no live account (they're deleted with it): nothing to record.
    if (!settings?.showActivity || !settings.showRecentGames) return false;

    const table = schema.userRecentGames;
    const values = {
      id: generate(),
      userId: session.userId,
      gameId: session.gameId === null ? null : BigInt(session.gameId),
      name: session.name,
      cover: session.cover,
      lastPlayedAt: session.endedAt,
    };
    const set = {
      name: sql`excluded.name`,
      cover: sql`excluded.cover`,
      lastPlayedAt: sql`GREATEST(${table.lastPlayedAt}, excluded.last_played_at)`,
    };
    await (session.gameId === null
      ? tx
          .insert(table)
          .values(values)
          .onConflictDoUpdate({
            target: [table.userId, table.name],
            targetWhere: isNull(table.gameId),
            set,
          })
      : tx
          .insert(table)
          .values(values)
          .onConflictDoUpdate({
            target: [table.userId, table.gameId],
            targetWhere: sql`${table.gameId} IS NOT NULL`,
            set,
          }));

    // The cap: the most recent ones stay, and nothing older than 90 days.
    const kept = tx
      .select({ id: table.id })
      .from(table)
      .where(eq(table.userId, session.userId))
      .orderBy(desc(table.lastPlayedAt))
      .limit(RECENT_GAMES_STORED);
    await tx
      .delete(table)
      .where(
        and(
          eq(table.userId, session.userId),
          or(notInArray(table.id, kept), lt(table.lastPlayedAt, recentGamesCutoff())),
        ),
      );
    return true;
  });
}

/**
 * Someone's latest games, most recent first and without the expired ones. The cover of
 * catalogue ones comes from `games` (the one the staff and the sweep maintain); own ones', from
 * what was stored. It doesn't look at settings or at who asks: that's the route's job.
 */
export async function recentGamesOf(db: Database, userId: bigint): Promise<RecentGame[]> {
  const table = schema.userRecentGames;
  const rows = await db
    .select({
      gameId: table.gameId,
      name: table.name,
      cover: table.cover,
      catalogCover: schema.games.igdbCover,
      lastPlayedAt: table.lastPlayedAt,
    })
    .from(table)
    .leftJoin(schema.games, eq(schema.games.id, table.gameId))
    .where(and(eq(table.userId, userId), gt(table.lastPlayedAt, recentGamesCutoff())))
    .orderBy(desc(table.lastPlayedAt))
    .limit(RECENT_GAMES_SHOWN);
  return rows.map((row) => ({
    gameId: row.gameId === null ? null : row.gameId.toString(),
    name: row.name,
    cover: row.gameId === null ? row.cover : row.catalogCover,
    lastPlayedAt: row.lastPlayedAt.toISOString(),
  }));
}

/** Deletes someone's history ("Clear my game history"). */
export async function clearRecentGames(db: Database, userId: bigint): Promise<void> {
  await db.delete(schema.userRecentGames).where(eq(schema.userRecentGames.userId, userId));
}

const BATCH_SIZE = 500;

/**
 * Everyone's expired rows, in batches (the API sweep, every hour): for whoever stopped playing
 * and doesn't write again, which the upsert cap no longer cleans. Through the `last_played_at`
 * index. Returns how many rows it deleted.
 */
export async function deleteExpiredRecentGames(
  db: Database,
  now = Date.now(),
  batches = 20,
): Promise<number> {
  const cutoff = recentGamesCutoff(now);
  const table = schema.userRecentGames;
  let deleted = 0;
  for (let batch = 0; batch < batches; batch++) {
    const candidates = db
      .select({ id: table.id })
      .from(table)
      .where(lt(table.lastPlayedAt, cutoff))
      .limit(BATCH_SIZE);
    const rows = await db
      .delete(table)
      .where(inArray(table.id, candidates))
      .returning({ id: table.id });
    deleted += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return deleted;
}

/**
 * Games (docs/02, games): the catalog the desktop downloads for detection, and the games
 * each user adds to their account from Settings › Games.
 *
 * What someone is playing now doesn't go through here: it goes through the gateway (op 3,
 * docs/03).
 */
import { and, asc, count, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  USER_GAMES_LIMIT,
  createUserGameSchema,
  generate,
  renameUserGameSchema,
  snowflakeSchema,
  type UserGame,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { compactCatalog } from '../games.js';
import { publishToUser } from '../gateway.js';
import { findOwnGameCoverInBackground } from '../igdb/index.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const params = z.object({ userGameId: snowflakeSchema });

/**
 * One, with its cover: the catalog's if it's one of its games (under another name), or the
 * one found by the name if it's custom.
 */
function toUserGame(
  row: typeof schema.userGames.$inferSelect,
  catalogCover: string | null,
): UserGame {
  return {
    id: row.id.toString(),
    name: row.name,
    executable: row.executable,
    gameId: row.gameId?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
    cover: row.gameId === null ? row.igdbCover : catalogCover,
  };
}

/**
 * A user's games, in order of addition. It goes by the `(user_id, executable)` index; the
 * catalog cover, by `games`'s primary key.
 */
async function gamesOf(userId: bigint): Promise<UserGame[]> {
  const rows = await db
    .select({ game: schema.userGames, cover: schema.games.igdbCover })
    .from(schema.userGames)
    .leftJoin(schema.games, eq(schema.games.id, schema.userGames.gameId))
    .where(eq(schema.userGames.userId, userId))
    .orderBy(asc(schema.userGames.id))
    .limit(USER_GAMES_LIMIT);
  return rows.map((row) => toUserGame(row.game, row.cover));
}

/**
 * After writing, to all their sessions: the desktop's detection uses them right away.
 * Returns the list, which is also where the route's answer comes from.
 */
async function announce(userId: bigint): Promise<UserGame[]> {
  const games = await gamesOf(userId);
  await publishToUser(userId, GatewayEvent.USER_GAMES_UPDATE, { games });
  return games;
}

/** The one from the list just read, or the row's without a cover if it isn't there (shouldn't happen). */
function fromList(games: readonly UserGame[], row: typeof schema.userGames.$inferSelect): UserGame {
  return games.find((game) => game.id === row.id.toString()) ?? toUserGame(row, null);
}

/** If it's custom, its cover is looked for in IGDB in the background; if found, the list travels again. */
function findItsCover(row: typeof schema.userGames.$inferSelect): void {
  if (row.gameId !== null || row.igdbCheckedAt !== null) return;
  findOwnGameCoverInBackground(row, async () => {
    await announce(row.userId);
  });
}

export function registerGameRoutes(app: FastifyInstance): void {
  /**
   * The compact catalog: id, name and executables per system. With an ETag: the desktop
   * stores it and asks with `If-None-Match`, so it's almost always an empty 304. It's always
   * revalidated (`no-cache`) and goes compressed if the client accepts it.
   */
  app.get('/api/v1/games/detectable', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.gameCatalog, session.userId.toString(), reply);

    const catalog = await compactCatalog();
    reply.header('etag', catalog.etag);
    reply.header('cache-control', 'private, no-cache');
    reply.header('vary', 'Origin, Accept-Encoding');
    if (request.headers['if-none-match'] === catalog.etag) return reply.status(304).send();

    reply.type('application/json; charset=utf-8');
    if (/\bgzip\b/.test(request.headers['accept-encoding'] ?? '')) {
      reply.header('content-encoding', 'gzip');
      return reply.send(catalog.gzip);
    }
    return reply.send(catalog.json);
  });

  app.get('/api/v1/users/@me/games', async (request) => {
    const session = await requireSession(request);
    return { games: await gamesOf(session.userId) };
  });

  /**
   * Adding one (chosen among the running processes) or giving another name to one from the
   * catalog. It's by executable: if it was already there, its name is changed.
   */
  app.post('/api/v1/users/@me/games', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.myGames, session.userId.toString(), reply);
    const input = createUserGameSchema.parse(request.body);

    // A catalog one that doesn't exist is stored as custom, without failing: the catalog changes.
    const gameId =
      input.gameId == null
        ? null
        : ((
            await db
              .select({ id: schema.games.id })
              .from(schema.games)
              .where(eq(schema.games.id, BigInt(input.gameId)))
              .limit(1)
          )[0]?.id ?? null);

    const [existing] = await db
      .select({ id: schema.userGames.id, name: schema.userGames.name })
      .from(schema.userGames)
      .where(
        and(
          eq(schema.userGames.userId, session.userId),
          eq(schema.userGames.executable, input.executable),
        ),
      )
      .limit(1);
    if (!existing) {
      const [howMany] = await db
        .select({ total: count() })
        .from(schema.userGames)
        .where(eq(schema.userGames.userId, session.userId));
      if ((howMany?.total ?? 0) >= USER_GAMES_LIMIT) {
        throw new ApiError(ErrorCode.GAME_LIMIT_REACHED, 400);
      }
    }

    const [row] = await db
      .insert(schema.userGames)
      .values({
        id: existing?.id ?? generate(),
        userId: session.userId,
        name: input.name,
        executable: input.executable,
        gameId,
      })
      .onConflictDoUpdate({
        target: [schema.userGames.userId, schema.userGames.executable],
        set: {
          name: input.name,
          gameId,
          // With another name, what was found in IGDB no longer holds: it's searched again.
          ...(existing?.name === input.name
            ? {}
            : { igdbId: null, igdbCover: null, igdbCheckedAt: null }),
        },
      })
      .returning();
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

    const games = await announce(session.userId);
    findItsCover(row);
    return reply.status(existing ? 200 : 201).send(fromList(games, row));
  });

  app.patch('/api/v1/users/@me/games/:userGameId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.myGames, session.userId.toString(), reply);
    const { userGameId } = params.parse(request.params);
    const { name } = renameUserGameSchema.parse(request.body);

    const where = and(
      eq(schema.userGames.id, BigInt(userGameId)),
      eq(schema.userGames.userId, session.userId),
    );
    const [before] = await db
      .select({ name: schema.userGames.name })
      .from(schema.userGames)
      .where(where)
      .limit(1);
    if (!before) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);

    const [row] = await db
      .update(schema.userGames)
      .set({
        name,
        // With another name, what was found in IGDB no longer holds: it's searched again.
        ...(before.name === name ? {} : { igdbId: null, igdbCover: null, igdbCheckedAt: null }),
      })
      .where(where)
      .returning();
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);

    const games = await announce(session.userId);
    findItsCover(row);
    return fromList(games, row);
  });

  app.delete('/api/v1/users/@me/games/:userGameId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.myGames, session.userId.toString(), reply);
    const { userGameId } = params.parse(request.params);

    const [row] = await db
      .delete(schema.userGames)
      .where(
        and(
          eq(schema.userGames.id, BigInt(userGameId)),
          eq(schema.userGames.userId, session.userId),
        ),
      )
      .returning({ id: schema.userGames.id });
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);

    await announce(session.userId);
    return reply.status(204).send();
  });
}

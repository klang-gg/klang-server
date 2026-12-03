/**
 * Searching GIFs (KLIPY) from our API: the key doesn't leave the server, the search is
 * rate-limited and the responses are kept in Valkey for a while (KLIPY charges by request
 * quota, and trending changes little).
 *
 * Without `KLIPY_API_KEY`, it answers 503: the picker says so and nothing else breaks.
 *
 * And the saved GIFs (docs/02, `gif_favorites`): the whole list (500 at most), saving and
 * removing. Each change reaches the user's other sessions through their channel
 * (`GIF_FAVORITE_ADD` and `GIF_FAVORITE_REMOVE`, docs/03), so the picker asks for the list
 * once per session and doesn't ask again.
 */
import { createHmac } from 'node:crypto';

import { and, count, desc, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  KLIPY_LOCALES,
  MAX_FAVORITE_GIFS,
  gifIdSchema,
  saveFavoriteGifSchema,
  searchGifsSchema,
  type FavoriteGif,
  type GifPage,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { klipyPage } from '../klipy-format.js';
import { acceptLanguageOf, localeOf } from '../locale.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import { valkey } from '../valkey.js';

const PER_PAGE = 24;

const favoriteParams = z.object({ gifId: gifIdSchema });

function toFavorite(row: typeof schema.gifFavorites.$inferSelect): FavoriteGif {
  return {
    id: row.gifId,
    title: row.title,
    url: row.url,
    preview: row.preview,
    poster: row.poster,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt.toISOString(),
  };
}
/** Trending changes little; a specific search, even less. */
const CACHE_SECONDS = { trending: 5 * 60, search: 30 * 60 } as const;

/**
 * Who searches, for KLIPY: an opaque and stable identifier per user, which doesn't reveal
 * who they are (nor our user id). The `klipy:` input stays: changing it would change the
 * `customer_id` KLIPY sees.
 */
function opaqueCustomer(userId: bigint): string {
  return createHmac('sha256', env.BETTER_AUTH_SECRET)
    .update(`klipy:${userId.toString()}`)
    .digest('hex')
    .slice(0, 32);
}

async function fetchFromKlipy(
  key: string,
  kind: 'trending' | 'search',
  page: number,
  userId: bigint,
  q: string,
  locale: string,
): Promise<GifPage> {
  // Trending and the results change with the language: they go separately in the cache.
  const cacheKey = `gifs:${locale}:${kind}:${String(page)}:${q.toLowerCase()}`;
  const cached = await valkey.get(cacheKey);
  if (cached !== null) return JSON.parse(cached) as GifPage;

  const params = new URLSearchParams({
    page: String(page),
    per_page: String(PER_PAGE),
    customer_id: opaqueCustomer(userId),
    locale,
    // Nothing racy: this is seen in conversations of every kind.
    rating: 'pg-13',
  });
  if (kind === 'search') params.set('q', q);

  let response: Response;
  try {
    response = await fetch(
      `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/${kind}?${params.toString()}`,
      { signal: AbortSignal.timeout(5000) },
    );
  } catch {
    throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503);
  }
  if (!response.ok) throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503);

  let result: GifPage;
  try {
    result = klipyPage(await response.json(), page);
  } catch {
    throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503);
  }
  await valkey.set(cacheKey, JSON.stringify(result), 'EX', CACHE_SECONDS[kind]);
  return result;
}

export function registerGifRoutes(app: FastifyInstance): void {
  app.get('/api/v1/gifs', async (request, reply) => {
    const session = await requireSession(request);
    const { q, page } = searchGifsSchema.parse(request.query);
    await enforce(BUCKETS.gifs, session.userId.toString(), reply);

    const key = env.KLIPY_API_KEY;
    if (key === undefined) throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503);

    const query = q ?? '';
    return fetchFromKlipy(
      key,
      query === '' ? 'trending' : 'search',
      page,
      session.userId,
      query,
      KLIPY_LOCALES[await localeOf(session.userId, acceptLanguageOf(request.headers))],
    );
  });

  /** Your saved GIFs, from newest to oldest. All of them: they're 500 at most. */
  app.get('/api/v1/users/@me/gif-favorites', async (request) => {
    const session = await requireSession(request);
    // Index: (user_id, created_at DESC).
    const rows = await db
      .select()
      .from(schema.gifFavorites)
      .where(eq(schema.gifFavorites.userId, session.userId))
      .orderBy(desc(schema.gifFavorites.createdAt))
      .limit(MAX_FAVORITE_GIFS);
    return { gifs: rows.map(toFavorite) };
  });

  /**
   * Saves a GIF. Saving it again changes nothing (not even its date). Only from KLIPY: the
   * schema checks it, because it's later rendered and sent as is.
   */
  app.put('/api/v1/users/@me/gif-favorites/:gifId', async (request, reply) => {
    const session = await requireSession(request);
    const { gifId } = favoriteParams.parse(request.params);
    const gif = saveFavoriteGifSchema.parse(request.body);
    await enforce(BUCKETS.gifFavorites, session.userId.toString(), reply);

    const [saved] = await db
      .select({ total: count() })
      .from(schema.gifFavorites)
      .where(eq(schema.gifFavorites.userId, session.userId));
    if ((saved?.total ?? 0) >= MAX_FAVORITE_GIFS) {
      const [alreadyThere] = await db
        .select({ gifId: schema.gifFavorites.gifId })
        .from(schema.gifFavorites)
        .where(
          and(eq(schema.gifFavorites.userId, session.userId), eq(schema.gifFavorites.gifId, gifId)),
        )
        .limit(1);
      if (alreadyThere) return reply.status(204).send();
      throw new ApiError(ErrorCode.GIF_FAVORITES_FULL, 400);
    }

    const [added] = await db
      .insert(schema.gifFavorites)
      .values({ userId: session.userId, gifId, ...gif })
      .onConflictDoNothing()
      .returning();
    // Postgres first, then the event: to your other sessions.
    if (added)
      await publishToUser(session.userId, GatewayEvent.GIF_FAVORITE_ADD, toFavorite(added));
    return reply.status(204).send();
  });

  /** Removes a GIF from the saved ones. Removing one that wasn't there isn't an error. */
  app.delete('/api/v1/users/@me/gif-favorites/:gifId', async (request, reply) => {
    const session = await requireSession(request);
    const { gifId } = favoriteParams.parse(request.params);
    await enforce(BUCKETS.gifFavorites, session.userId.toString(), reply);

    const removed = await db
      .delete(schema.gifFavorites)
      .where(
        and(eq(schema.gifFavorites.userId, session.userId), eq(schema.gifFavorites.gifId, gifId)),
      )
      .returning({ gifId: schema.gifFavorites.gifId });
    if (removed.length > 0) {
      await publishToUser(session.userId, GatewayEvent.GIF_FAVORITE_REMOVE, { id: gifId });
    }
    return reply.status(204).send();
  });
}

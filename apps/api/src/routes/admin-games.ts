/**
 * The game catalog in the admin panel (docs/02, staff overrides): the list with
 * its figures, each game's details page to edit it or pick its cover in IGDB, creating one
 * that isn't there, and the maintenance jobs (game-jobs.ts).
 *
 * It's platform configuration, so it's for admins. Every change and every job launched
 * stays in the staff audit log; changes rebuild the desktop's compact catalog in every API
 * and the cover the gateway has in memory.
 */
import type { OutgoingHttpHeaders } from 'node:http';

import { and, desc, eq, ilike, isNotNull, isNull, lt, or, schema, sql } from '@klang/db';
import {
  ErrorCode,
  gameFilterSchema,
  igdbSearchSchema,
  createGameSchema,
  updateGameSchema,
  generate,
  launchGameTaskSchema,
  gameCoverSchema,
  MAX_ID,
  type AdminGameCounts,
  type AdminGameDetail,
  type AdminGameRow,
  type AdminPage,
  type IgdbCandidate,
  type GameExecutable,
  type GameTasksState,
  type GameFilter,
  type GameTask,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { startTask, subscribeToTasks, readTaskStatus } from '../game-jobs.js';
import { catalogChanged, forgetCoverInGateway } from '../games.js';
import { searchCandidates, igdbGameById } from '../igdb/covers.js';
import { igdb } from '../igdb/index.js';
import { readStaffDetails } from '../legacy-stored.js';
import { logger } from '../logger.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { anyIdSchema, searchedId } from '../staff-ids.js';
import { adminUsers, recordStaffAction, requireStaff } from '../staff.js';

const PAGE = 50;
/** The live status's heartbeat, and how long each connection lives before reopening. */
const SSE_HEARTBEAT_MS = 25 * 1000;
const SSE_LIFETIME_MS = 10 * 60 * 1000;
/** How much of the audit log is shown on a game's details page. */
const AUDIT_ROWS = 20;

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  filter: gameFilterSchema.optional(),
  before: anyIdSchema.optional(),
});

type GameRow = typeof schema.games.$inferSelect;
const g = schema.games;

function toRow(f: GameRow): AdminGameRow {
  return {
    id: f.id.toString(),
    discordId: f.discordId?.toString() ?? null,
    name: f.name,
    aliases: f.aliases,
    executables: f.executables,
    steamAppId: f.steamAppId,
    igdbId: f.igdbId,
    cover: f.igdbCover,
    igdbCheckedAt: f.igdbCheckedAt?.toISOString() ?? null,
    updatedAt: f.updatedAt.toISOString(),
    editedByStaffAt: f.editedByStaffAt?.toISOString() ?? null,
    coverByStaffAt: f.coverByStaffAt?.toISOString() ?? null,
    hiddenAt: f.hiddenAt?.toISOString() ?? null,
  };
}

function byFilter(filter: GameFilter | undefined) {
  switch (filter) {
    case 'with-cover':
      return isNotNull(g.igdbCover);
    case 'without-cover':
      return and(isNull(g.igdbCover), isNotNull(g.igdbCheckedAt));
    case 'unreviewed':
      return isNull(g.igdbCheckedAt);
    case 'discord':
      return isNotNull(g.discordId);
    case 'staff':
      return isNull(g.discordId);
    case 'hidden':
      return isNotNull(g.hiddenAt);
    case undefined:
      return undefined;
  }
}

/**
 * By name, alias or executable; a number, also by any of its ids (ours, internal or compatible;
 * Discord's, Steam's and IGDB's).
 */
function bySearch(q: string | undefined) {
  if (!q) return undefined;
  const pattern = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
  const own = searchedId(q);
  // Past a `bigint` it isn't anybody's id (and Postgres would refuse the comparison).
  const number = /^\d{1,19}$/.test(q) && BigInt(q) <= MAX_ID ? BigInt(q) : null;
  const small = number !== null && number <= 2_147_483_647n ? Number(number) : null;
  return or(
    ilike(g.name, pattern),
    // No index (docs/02, staff overrides): some ten thousand rows, from the panel.
    ilike(sql`array_to_string(${g.aliases}, ' ')`, pattern),
    ilike(sql`${g.executables}::text`, pattern),
    own === null ? undefined : eq(g.id, own),
    number === null ? undefined : eq(g.discordId, number),
    small === null ? undefined : eq(g.steamAppId, small),
    small === null ? undefined : eq(g.igdbId, small),
  );
}

async function readGame(id: bigint): Promise<GameRow> {
  const [row] = await db.select().from(g).where(eq(g.id, id)).limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);
  return row;
}

async function details(row: GameRow): Promise<AdminGameDetail> {
  // By the audit log's `(target_type, target_id)` index.
  const auditRows = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(eq(schema.staffAuditLogs.targetType, 'game'), eq(schema.staffAuditLogs.targetId, row.id)),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(AUDIT_ROWS);
  const who = await adminUsers(auditRows.map((r) => r.staffId));
  return {
    ...toRow(row),
    log: auditRows.map((r) => ({
      id: r.id.toString(),
      staff: who.get(r.staffId.toString()) ?? null,
      action: r.action,
      targetType: r.targetType,
      targetId: r.targetId?.toString() ?? null,
      reason: r.reason,
      details: readStaffDetails(r.details ?? null),
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

/** Without repeats (by OS and name) and in the order they arrive. */
function dedupe(executables: readonly GameExecutable[]): GameExecutable[] {
  const seen = new Map<string, GameExecutable>();
  for (const e of executables) seen.set(`${e.os}:${e.name}`, e);
  return [...seen.values()];
}

function cleanAliases(aliases: readonly string[], name: string): string[] {
  return [...new Set(aliases)].filter((a) => a !== name);
}

function noIgdb(): never {
  throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503, {
    igdb: 'IGDB is not configured (IGDB_CLIENT_ID, IGDB_CLIENT_SECRET).',
  });
}

function igdbNotAnswering(error: unknown): never {
  logger.warn({ err: error }, 'igdb: did not answer a search from the panel');
  throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 502, { igdb: 'IGDB did not answer.' });
}

async function jobsStatus(): Promise<GameTasksState> {
  const { current, last } = await readTaskStatus();
  return { current, last, igdb: igdb() !== null, catalog: env.GAMES_CATALOG_URL !== '' };
}

/** After a change: the desktop and the gateway, up to date. */
async function changed(id: bigint, { cover }: { cover: boolean }): Promise<void> {
  await catalogChanged();
  if (cover) await forgetCoverInGateway(id);
}

export function registerAdminGameRoutes(app: FastifyInstance): void {
  app.get('/api/admin/v1/games', async (request): Promise<AdminPage<AdminGameRow>> => {
    await requireStaff(request, { admin: true });
    const { q, filter: filter, before } = listQuery.parse(request.query);
    const rows = await db
      .select()
      .from(g)
      .where(
        and(byFilter(filter), bySearch(q), before === undefined ? undefined : lt(g.id, before)),
      )
      .orderBy(desc(g.id))
      .limit(PAGE);
    const items = rows.map(toRow);
    return { items, next: items.length === PAGE ? (items.at(-1)?.id ?? null) : null };
  });

  app.get('/api/admin/v1/games/stats', async (request): Promise<AdminGameCounts> => {
    await requireStaff(request, { admin: true });
    // One pass over the table, no index: some ten thousand rows.
    const [figures] = await db
      .select({
        total: sql<number>`count(*)::int`,
        withCover: sql<number>`(count(*) filter (where ${g.igdbCover} is not null))::int`,
        withoutCover: sql<number>`(count(*) filter (where ${g.igdbCover} is null and ${g.igdbCheckedAt} is not null))::int`,
        unchecked: sql<number>`(count(*) filter (where ${g.igdbCheckedAt} is null))::int`,
        hidden: sql<number>`(count(*) filter (where ${g.hiddenAt} is not null))::int`,
        byStaff: sql<number>`(count(*) filter (where ${g.discordId} is null))::int`,
      })
      .from(g);
    return (
      figures ?? { total: 0, withCover: 0, withoutCover: 0, unchecked: 0, hidden: 0, byStaff: 0 }
    );
  });

  app.get('/api/admin/v1/games/igdb', async (request, reply): Promise<IgdbCandidate[]> => {
    const me = await requireStaff(request, { admin: true });
    const { q } = igdbSearchSchema.parse(request.query);
    await enforce(BUCKETS.gameIgdb, me.userId.toString(), reply);
    const client = igdb();
    if (!client) noIgdb();
    try {
      return await searchCandidates(client, q);
    } catch (error) {
      igdbNotAnswering(error);
    }
  });

  app.get('/api/admin/v1/games/tasks', async (request): Promise<GameTasksState> => {
    await requireStaff(request, { admin: true });
    return jobsStatus();
  });

  /**
   * The jobs' status live, without polling: an `EventSource` (Server-Sent Events) that
   * receives the whole status when opened and every time a job progresses or ends in any
   * API (pub/sub `games:tasks`). The panel only opens it while on the games screen. It
   * closes after ten minutes (the browser reopens it by itself) so a closed session or a
   * removed role don't stay listening.
   */
  app.get('/api/admin/v1/games/tasks/events', async (request, reply) => {
    await requireStaff(request, { admin: true });
    // The ones the API already set (CORS, security): with `hijack`, Fastify no longer sends them.
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) headers[name] = value;
    }
    reply.hijack();
    const out = reply.raw;
    out.writeHead(200, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let sending = false;
    let again = false;
    let closed = false;
    const send = async (): Promise<void> => {
      if (closed) return;
      // Progress bursts are merged: one read at a time, and another when it finishes if
      // another notice arrived meanwhile.
      if (sending) {
        again = true;
        return;
      }
      sending = true;
      try {
        const status = await jobsStatus();
        // `writableEnded` and not `closed`: it may have closed while reading.
        if (!out.writableEnded) {
          out.write(`event: state\ndata: ${JSON.stringify(status)}\n\n`);
        }
      } catch (error) {
        logger.warn({ err: error }, 'games: could not read the jobs status');
      } finally {
        sending = false;
        if (again) {
          again = false;
          void send();
        }
      }
    };
    const unsubscribe = subscribeToTasks(() => void send());
    // A heartbeat (comment) so no proxy closes it as idle and, while at it, the status is
    // checked again: a job cut off in another API doesn't notify anything.
    const heartbeat = setInterval(() => {
      if (!closed) out.write(': heartbeat\n\n');
      void send();
    }, SSE_HEARTBEAT_MS);
    const end = setTimeout(() => out.end(), SSE_LIFETIME_MS);
    const close = (): void => {
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
      clearTimeout(end);
    };
    out.on('close', close);
    // Reconnect in 3 s if it gets cut.
    out.write('retry: 3000\n\n');
    await send();
  });

  app.post('/api/admin/v1/games/tasks', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { type: kind } = launchGameTaskSchema.parse(request.body);
    await enforce(BUCKETS.gameMaintenance, me.userId.toString(), reply);
    if (kind !== 'sync' && igdb() === null) noIgdb();
    if (kind === 'sync' && env.GAMES_CATALOG_URL === '' && igdb() === null) {
      throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 503, {
        catalog: 'Neither GAMES_CATALOG_URL nor IGDB is configured.',
      });
    }
    const who = (await adminUsers([me.userId])).get(me.userId.toString()) ?? null;
    const started = await startTask(kind, who);
    if (!started) {
      throw new ApiError(ErrorCode.SERVICE_UNAVAILABLE, 409, {
        task: 'Another catalog task is running.',
      });
    }
    // It runs in the background: the panel follows it with `GET /games/tasks`.
    void started.finished;
    await recordStaffAction({
      staffId: me.userId,
      action: 'game_task_start',
      targetType: 'game_task',
      targetId: BigInt(started.task.id),
      details: { type: kind },
    });
    const response: GameTask = started.task;
    return reply.status(202).send(response);
  });

  app.get('/api/admin/v1/games/:id', async (request): Promise<AdminGameDetail> => {
    await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    return details(await readGame(id));
  });

  app.post('/api/admin/v1/games', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const input = createGameSchema.parse(request.body);
    await enforce(BUCKETS.gameEdit, me.userId.toString(), reply);
    const now = new Date();
    const [row] = await db
      .insert(g)
      .values({
        id: generate(),
        // No `discord_id`: the import doesn't touch it and the sweep doesn't delete it.
        discordId: null,
        name: input.name,
        aliases: cleanAliases(input.aliases, input.name),
        executables: dedupe(input.executables),
        editedByStaffAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    await recordStaffAction({
      staffId: me.userId,
      action: 'game_create',
      targetType: 'game',
      targetId: row.id,
      details: { name: row.name, executables: row.executables },
    });
    await changed(row.id, { cover: false });
    return reply.status(201).send(await details(row));
  });

  app.patch('/api/admin/v1/games/:id', async (request, reply): Promise<AdminGameDetail> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const input = updateGameSchema.parse(request.body);
    await enforce(BUCKETS.gameEdit, me.userId.toString(), reply);
    const before = await readGame(id);
    if (input.fromDiscord && before.discordId === null) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        fromDiscord: 'This game is not from the Discord list.',
      });
    }

    const now = new Date();
    const name = input.name ?? before.name;
    const data = {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.aliases === undefined ? {} : { aliases: cleanAliases(input.aliases, name) }),
      ...(input.executables === undefined ? {} : { executables: dedupe(input.executables) }),
    };
    const edited = Object.keys(data).length > 0;
    const [after] = await db
      .update(g)
      .set({
        ...data,
        ...(edited ? { editedByStaffAt: now } : {}),
        ...(input.fromDiscord ? { editedByStaffAt: null } : {}),
        ...(input.hidden === undefined ? {} : { hiddenAt: input.hidden ? now : null }),
      })
      .where(eq(g.id, before.id))
      .returning();
    if (!after) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);

    // What changed, with how it was: the audit log can't be edited, so whatever was
    // overwritten stays recorded there.
    const changes: Record<string, unknown> = {};
    if (input.name !== undefined && before.name !== after.name) {
      changes['name'] = { before: before.name, after: after.name };
    }
    if (input.aliases !== undefined) {
      changes['aliases'] = { before: before.aliases, after: after.aliases };
    }
    if (input.executables !== undefined) {
      changes['executables'] = { before: before.executables, after: after.executables };
    }
    if (input.hidden !== undefined) changes['hidden'] = input.hidden;
    if (input.fromDiscord) changes['fromDiscord'] = true;
    await recordStaffAction({
      staffId: me.userId,
      action: 'game_update',
      targetType: 'game',
      targetId: after.id,
      details: changes,
    });
    await changed(after.id, { cover: false });
    return details(after);
  });

  app.put('/api/admin/v1/games/:id/cover', async (request, reply): Promise<AdminGameDetail> => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const input = gameCoverSchema.parse(request.body);
    await enforce(BUCKETS.gameEdit, me.userId.toString(), reply);
    const before = await readGame(id);
    const now = new Date();

    let change: Partial<GameRow>;
    if ('automatic' in input) {
      // It belongs to the sweep again: the next pass matches it like any other.
      change = { coverByStaffAt: null, igdbCheckedAt: null };
    } else if (input.igdbId === null) {
      change = { igdbId: null, igdbCover: null, igdbCheckedAt: now, coverByStaffAt: now };
    } else {
      const client = igdb();
      if (!client) noIgdb();
      let chosen: IgdbCandidate | null;
      try {
        chosen = await igdbGameById(client, input.igdbId);
      } catch (error) {
        igdbNotAnswering(error);
      }
      if (!chosen) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          igdbId: 'IGDB has no game with that id.',
        });
      }
      change = {
        igdbId: chosen.igdbId,
        igdbCover: chosen.cover,
        igdbCheckedAt: now,
        coverByStaffAt: now,
      };
    }
    const [after] = await db.update(g).set(change).where(eq(g.id, before.id)).returning();
    if (!after) throw new ApiError(ErrorCode.UNKNOWN_GAME, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'game_update',
      targetType: 'game',
      targetId: after.id,
      details: {
        cover: {
          before: { igdbId: before.igdbId, cover: before.igdbCover },
          after:
            'automatic' in input ? 'automatica' : { igdbId: after.igdbId, cover: after.igdbCover },
        },
      },
    });
    await changed(after.id, { cover: true });
    return details(after);
  });
}

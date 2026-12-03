/**
 * A server's statistics routes (docs/02, stats; docs/09).
 *
 * They all require `VIEW_GUILD_INSIGHTS` (docs/04) and that the guild is a server. The
 * shared panels also require `MANAGE_GUILD`; the personal ones belong only to their maker.
 * `paneles.ts` decides it with the rules in `@klang/shared`.
 */
import {
  Permission,
  statsQuerySchema,
  createDashboardSchema,
  updateDashboardSchema,
  reorderDashboardsSchema,
  snowflakeSchema,
  type Dashboard,
  type ServerDashboards,
  type StatsResponse,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assertServerGuild } from '../emojis.js';
import { acceptLanguageOf, localeOf } from '../locale.js';
import { requireGuildPermission } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import {
  openStats,
  deleteDashboard,
  createDashboard,
  updateDashboard,
  listDashboards,
  reorderDashboards,
} from '../stats/dashboards.js';
import { runStatsQuery } from '../stats/query.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const panelParams = guildParams.extend({ dashboardId: snowflakeSchema });

/** Viewing the statistics: the permission and that it's a server. Returns the permissions. */
async function requireView(guildId: bigint, userId: bigint): Promise<bigint> {
  const access = await requireGuildPermission(guildId, userId, Permission.VIEW_GUILD_INSIGHTS);
  await assertServerGuild(guildId);
  return access.permissions;
}

export function registerStatsRoutes(app: FastifyInstance): void {
  /**
   * The panels: the shared ones and yours. The first time someone opens a server's
   * statistics, it creates the "Overview" one (in their language) and starts counting the
   * past in the background (`backfilling`).
   */
  app.get(
    '/api/v1/guilds/:guildId/stats/dashboards',
    async (request): Promise<ServerDashboards> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      const id = BigInt(guildId);
      const permissions = await requireView(id, session.userId);
      const backfilling = await openStats(
        id,
        await localeOf(session.userId, acceptLanguageOf(request.headers)),
      );
      return listDashboards(id, session.userId, permissions, backfilling);
    },
  );

  app.post(
    '/api/v1/guilds/:guildId/stats/dashboards',
    async (request, reply): Promise<Dashboard> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      const data = createDashboardSchema.parse(request.body);
      const permissions = await requireView(BigInt(guildId), session.userId);
      await enforce(BUCKETS.statsDashboards, session.userId.toString(), reply);
      const panel = await createDashboard(BigInt(guildId), session.userId, permissions, data);
      return reply.status(201).send(panel);
    },
  );

  /** Ordering the shared ones or yours. Before a panel's route: it's a fixed one. */
  app.put('/api/v1/guilds/:guildId/stats/dashboards/order', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { shared, ids } = reorderDashboardsSchema.parse(request.body);
    const permissions = await requireView(BigInt(guildId), session.userId);
    await enforce(BUCKETS.statsDashboards, session.userId.toString(), reply);
    await reorderDashboards(BigInt(guildId), session.userId, permissions, shared, ids);
    return reply.status(204).send();
  });

  app.patch(
    '/api/v1/guilds/:guildId/stats/dashboards/:dashboardId',
    async (request, reply): Promise<Dashboard> => {
      const session = await requireSession(request);
      const { guildId, dashboardId } = panelParams.parse(request.params);
      const changes = updateDashboardSchema.parse(request.body);
      const permissions = await requireView(BigInt(guildId), session.userId);
      await enforce(BUCKETS.statsDashboards, session.userId.toString(), reply);
      return updateDashboard(
        BigInt(guildId),
        BigInt(dashboardId),
        session.userId,
        permissions,
        changes,
      );
    },
  );

  app.delete('/api/v1/guilds/:guildId/stats/dashboards/:dashboardId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, dashboardId } = panelParams.parse(request.params);
    const permissions = await requireView(BigInt(guildId), session.userId);
    await enforce(BUCKETS.statsDashboards, session.userId.toString(), reply);
    await deleteDashboard(BigInt(guildId), BigInt(dashboardId), session.userId, permissions);
    return reply.status(204).send();
  });

  /**
   * Computing several widgets at once (a panel's, or a single one for the catalog's
   * preview). It's a POST because the query doesn't fit well in a URL; it changes nothing.
   */
  app.post(
    '/api/v1/guilds/:guildId/stats/query',
    async (request, reply): Promise<StatsResponse> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      const query = statsQuerySchema.parse(request.body);
      const permissions = await requireView(BigInt(guildId), session.userId);
      await enforce(BUCKETS.stats, session.userId.toString(), reply);
      return runStatsQuery(BigInt(guildId), session.userId, permissions, query);
    },
  );
}

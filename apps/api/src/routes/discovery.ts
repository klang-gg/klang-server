/**
 * Discovery (docs/00; docs/02, discovery): the public list, joining without an invite and
 * the server's setting.
 *
 * The list is visible without an account (the /discover page is public): its limit goes
 * per IP for those not signed in and per user for those who are, so as not to punish a
 * whole office behind the same IP. Joining, on the other hand, requires a session, like an
 * invite.
 */
import { serverFor } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  Permission,
  discoveryListQuery,
  snowflakeSchema,
  updateDiscoverySchema,
  type DiscoverySettings,
  type DiscoveryPage,
  type Server,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import {
  discoverySettings,
  saveDiscoverySettings,
  discoveryPage,
  joinFromDiscovery,
} from '../discovery.js';
import { ApiError } from '../errors.js';
import { publishToGuild, publishToUser } from '../gateway.js';
import { invalidateOnlineCount } from '../online-count.js';
import { requireGuildPermission } from '../permissions.js';
import { watchJoins } from '../raid-protection.js';
import { BUCKETS, enforce, ipSubject } from '../rate-limit.js';
import { audit, memberOf } from '../servers.js';
import { requireSession, optionalSession } from '../session.js';
import { countJoin } from '../stats/count.js';
import { sendWelcome } from '../welcome.js';

const guildParams = z.object({ guildId: snowflakeSchema });

/** The only Discovery route that doesn't require a session (server.ts lets it through without one). */
export const DISCOVERY_ROUTE = '/api/v1/discovery/guilds';

export function registerDiscoveryRoutes(app: FastifyInstance): void {
  app.get(DISCOVERY_ROUTE, async (request, reply): Promise<DiscoveryPage> => {
    const query = discoveryListQuery.parse(request.query);
    const session = await optionalSession(request);
    await enforce(
      BUCKETS.discovery,
      session ? `u:${session.userId.toString()}` : `ip:${ipSubject(request)}`,
      reply,
    );
    // The cache is Valkey's (one minute): the response, like all of /api/, goes `no-store`.
    return discoveryPage(query);
  });

  /**
   * Joining a server listed in Discovery, without an invite. Symmetric to leaving
   * (`DELETE /guilds/:id/members/@me`), and with the same notices as joining with an
   * invite: your new view to you and the new member to those inside.
   */
  app.put('/api/v1/guilds/:guildId/members/@me', async (request, reply): Promise<Server> => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await enforce(BUCKETS.discoveryJoin, session.userId.toString(), reply);

    const id = BigInt(guildId);
    const { joined: isNew } = await joinFromDiscovery(id, session.userId);
    const view = await serverFor(db, id, session.userId);
    if (!view) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

    if (isNew) {
      countJoin(id);
      await publishToUser(session.userId, GatewayEvent.GUILD_CREATE, view);
      const member = await memberOf(id, session.userId);
      if (member) await publishToGuild(id, GatewayEvent.GUILD_MEMBER_ADD, member);
      await invalidateOnlineCount(id);
      await sendWelcome(id, session.userId);
      // The raid alert, in the background (docs/02, raid protection).
      void watchJoins(id, session.userId);
    }
    return view;
  });

  /** The setting, for whoever manages the server: how it is and, if it isn't listed, why. */
  app.get('/api/v1/guilds/:guildId/discovery', async (request): Promise<DiscoverySettings> => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);
    return discoverySettings(BigInt(guildId));
  });

  app.patch('/api/v1/guilds/:guildId/discovery', async (request): Promise<DiscoverySettings> => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const changes = updateDiscoverySchema.parse(request.body);
    await requireGuildPermission(BigInt(guildId), session.userId, Permission.MANAGE_GUILD);

    const before = await saveDiscoverySettings(BigInt(guildId), changes);
    await audit({
      guildId: BigInt(guildId),
      actorId: session.userId,
      action: 'guild_update',
      // Stored keys (`audit_log.changes`): see the notes.
      changes: {
        discovery: {
          before: {
            enabled: before.discoverable,
            description: before.discoveryDescription,
            category: before.discoveryCategory,
            tags: before.discoveryTags,
          },
          after: changes,
        },
      },
    });
    return discoverySettings(BigInt(guildId));
  });
}

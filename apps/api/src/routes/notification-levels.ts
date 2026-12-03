/**
 * Your notification level in a server (docs/02 and docs/03, notification level; Klang
 * 0.0.24): every message, only mentions (the default) or nothing, **for you**, like Discord's
 * notification settings of a server.
 *
 * It hangs from `@me` because it's yours, like the mutes: only a server you're a member of.
 * It's stored in your member row (`guild_members.notification_level`, NULL for "only
 * mentions") and each change reaches all your sessions through your channel
 * (`USER_NOTIFICATION_LEVEL_UPDATE`), also the one that did it, which has already rendered it.
 *
 * Nothing here touches the message path (docs/01, critical path) nor the counters: the client
 * uses it to decide what sounds and notifies.
 */
import { and, eq, inArray, schema } from '@klang/db';
import { GatewayEvent, type UserNotificationLevelUpdatePayload } from '@klang/protocol';
import {
  ErrorCode,
  notificationLevelRequestSchema,
  snowflakeSchema,
  storedNotificationLevel,
  type GuildNotificationLevel,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const params = z.object({ guildId: snowflakeSchema });

export function registerNotificationLevelRoutes(app: FastifyInstance): void {
  /**
   * Sets your level in a server: `{ level }`, `all`, `mentions` or `nothing`. `mentions`
   * goes back to the default (NULL). Returns the level as it ends up.
   */
  app.put(
    '/api/v1/users/@me/guilds/:guildId/notification-level',
    async (request, reply): Promise<GuildNotificationLevel> => {
      const session = await requireSession(request);
      const { guildId } = params.parse(request.params);
      // The same bucket as muting: it's the same kind of change, from the same menu.
      await enforce(BUCKETS.mute, session.userId.toString(), reply);
      const { level } = notificationLevelRequestSchema.parse(request.body);

      // Your row, only in a server: a DM or a group has no level (it's muted whole). Without
      // the row, or in a DM or a group, 404, like a server that doesn't exist.
      const servers = db
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(and(eq(schema.guilds.id, BigInt(guildId)), eq(schema.guilds.type, 'server')));
      const rows = await db
        .update(schema.guildMembers)
        .set({ notificationLevel: storedNotificationLevel(level) })
        .where(
          and(
            eq(schema.guildMembers.guildId, BigInt(guildId)),
            eq(schema.guildMembers.userId, session.userId),
            inArray(schema.guildMembers.guildId, servers),
          ),
        )
        .returning({ guildId: schema.guildMembers.guildId });
      if (rows.length === 0) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

      const update: UserNotificationLevelUpdatePayload = { guildId, level };
      await publishToUser(session.userId, GatewayEvent.USER_NOTIFICATION_LEVEL_UPDATE, update);
      return update;
    },
  );
}

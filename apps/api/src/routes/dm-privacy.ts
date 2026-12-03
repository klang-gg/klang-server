/**
 * Your DM privacy that hangs from your member row (Klang 0.0.28; docs/02, "Perfil y privacidad"):
 *
 * - **R3**, per server: "Privacy › Allow direct messages from server members" in the server
 *   menu (`guild_members.allow_dms`). Off, that server doesn't count as shared for "Who can send
 *   you direct messages" nor for "Who can send you friend requests" (dm-privacy.ts).
 * - **R2**, accepting a message request (`guild_members.request_since`): the DM goes to your
 *   list. Ignoring it is closing it (`DELETE /channels/:id`); blocking, the relationships route.
 *
 * Both are yours, like the mutes and the pins: `@me/guilds/:guildId`, your row by its key, and
 * each change reaches all your sessions through your channel, also the one that did it. Nothing
 * here touches the message path (docs/01, critical path).
 */
import { and, eq, inArray, ne, schema } from '@klang/db';
import { GatewayEvent, type UserGuildPrivacyUpdatePayload } from '@klang/protocol';
import { ErrorCode, guildPrivacyRequestSchema, snowflakeSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { announceRequestAccepted } from '../conversation-events.js';
import { acceptRequest, memberIdsOf } from '../conversations.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const params = z.object({ guildId: snowflakeSchema });

/** Your DM's channel, by your row's key; a server, a group or someone else's DM, `null`. */
async function ownDmChannel(guildId: bigint, userId: bigint): Promise<bigint | null> {
  const [row] = await db
    .select({ channelId: schema.channels.id })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .innerJoin(
      schema.channels,
      // DMs have no threads; the condition is what lets the join use the partial index.
      and(eq(schema.channels.guildId, schema.guilds.id), ne(schema.channels.type, 'thread')),
    )
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        eq(schema.guilds.type, 'dm'),
      ),
    )
    .limit(1);
  return row?.channelId ?? null;
}

export function registerDmPrivacyRoutes(app: FastifyInstance): void {
  /**
   * R3: whether you allow DMs from this server's members, `{ allowDms }`. Only a server you're
   * in; a DM, a group or a server you aren't in, `5001`. Returns it as it ends up.
   */
  app.put(
    '/api/v1/users/@me/guilds/:guildId/privacy',
    async (request, reply): Promise<UserGuildPrivacyUpdatePayload> => {
      const session = await requireSession(request);
      const { guildId } = params.parse(request.params);
      // The same bucket as muting: the same kind of change, from the same menu.
      await enforce(BUCKETS.mute, session.userId.toString(), reply);
      const { allowDms } = guildPrivacyRequestSchema.parse(request.body);

      const servers = db
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(and(eq(schema.guilds.id, BigInt(guildId)), eq(schema.guilds.type, 'server')));
      const rows = await db
        .update(schema.guildMembers)
        .set({ allowDms })
        .where(
          and(
            eq(schema.guildMembers.guildId, BigInt(guildId)),
            eq(schema.guildMembers.userId, session.userId),
            inArray(schema.guildMembers.guildId, servers),
          ),
        )
        .returning({ guildId: schema.guildMembers.guildId });
      if (rows.length === 0) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

      // Through your channel, which also drops the access cache of your DMs: whether someone
      // can write to you may have just changed (gateway.ts, `CHANGE_USER_ACCESS`).
      const update: UserGuildPrivacyUpdatePayload = { guildId, allowDms };
      await publishToUser(session.userId, GatewayEvent.USER_GUILD_PRIVACY_UPDATE, update);
      return update;
    },
  );

  /**
   * R2: accepting a message request. The DM goes to your list, with a `CHANNEL_UPDATE`
   * (`requestSince: null`) to your sessions only; the other person isn't told anything. Already
   * accepted (or never a request), 204 without an event. Not your DM, `5001`.
   */
  app.delete('/api/v1/users/@me/guilds/:guildId/message-request', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = params.parse(request.params);
    await enforce(BUCKETS.mute, session.userId.toString(), reply);

    const id = BigInt(guildId);
    const channelId = await ownDmChannel(id, session.userId);
    if (channelId === null) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

    if (await acceptRequest(id, session.userId)) {
      await announceRequestAccepted(
        { guildId: id, channelId, memberIds: await memberIdsOf(id) },
        session.userId,
      );
    }
    return reply.status(204).send();
  });
}

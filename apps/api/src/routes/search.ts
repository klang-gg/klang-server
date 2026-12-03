import { searchMessagesSchema, snowflakeSchema } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requireGuildMembership } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { searchMessages, searchableChannels } from '../search.js';
import { requireSession } from '../session.js';
import { threadIdsIn } from '../threads.js';

const guildParams = z.object({ guildId: snowflakeSchema });

export function registerSearchRoutes(app: FastifyInstance): void {
  /**
   * Searches messages in a server, a DM or a group: all three are a guild (docs/02), and
   * the search is written once.
   *
   * One has to be a member (and the server can't be suspended). In a server it only
   * searches the text and voice channels this user sees, computed here; a `channelId` they
   * don't see is dropped without saying whether it exists, as in the rest of the API.
   */
  app.get('/api/v1/guilds/:guildId/messages/search', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const query = searchMessagesSchema.parse(request.query);

    await requireGuildMembership(BigInt(guildId), session.userId);
    await enforce(BUCKETS.search, session.userId.toString(), reply);

    const visible = await searchableChannels(BigInt(guildId), session.userId);
    const requested = query.channelId?.map(BigInt);
    const channels =
      requested === undefined || requested.length === 0
        ? visible
        : visible.filter((id) => requested.includes(id));

    // And their threads (docs/02, threads): a thread is seen by whoever sees its channel.
    const threads = await threadIdsIn(channels);

    return searchMessages({
      guildId: BigInt(guildId),
      viewerId: session.userId,
      channels: [...channels, ...threads],
      threadIds: new Set(threads),
      query,
    });
  });
}

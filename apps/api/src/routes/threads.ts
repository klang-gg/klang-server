/**
 * Public threads' routes (Klang 0.0.24, docs/02, threads; docs/09). The messages of a thread
 * go through the channel routes (`/channels/:threadId/messages`…), and renaming, locking and
 * deleting one through `PATCH` and `DELETE /channels/:threadId`: a thread is a channel.
 */
import {
  ErrorCode,
  createThreadFromMessageSchema,
  createThreadSchema,
  listThreadsSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { requireConversationAccess } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import {
  createStandaloneThread,
  createThreadFromMessage,
  listThreads,
  setFollowing,
} from '../threads.js';

const channelParams = z.object({ channelId: snowflakeSchema });
const messageParams = channelParams.extend({ messageId: snowflakeSchema });

export function registerThreadRoutes(app: FastifyInstance): void {
  /**
   * Opens a thread from a message, with the message's id: `CREATE_THREADS` in its channel (and
   * the verification level, and the AutoMod on its name). 10 every 10 minutes per person, and
   * 1000 active threads per server.
   */
  app.post('/api/v1/channels/:channelId/messages/:messageId/threads', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = messageParams.parse(request.params);
    const { name } = createThreadFromMessageSchema.parse(request.body);

    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    await enforce(BUCKETS.threadCreate, session.userId.toString(), reply);
    const thread = await createThreadFromMessage({
      access,
      messageId: BigInt(messageId),
      name,
      userId: session.userId,
      log: request.log,
    });
    return reply.status(201).send(thread);
  });

  /** Opens a standalone thread, with its notice in the channel. The same as above. */
  app.post('/api/v1/channels/:channelId/threads', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const { name } = createThreadSchema.parse(request.body);

    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    await enforce(BUCKETS.threadCreate, session.userId.toString(), reply);
    const { thread } = await createStandaloneThread({
      access,
      name,
      userId: session.userId,
      log: request.log,
    });
    return reply.status(201).send(thread);
  });

  /**
   * A channel's threads: `?active=true` the active ones (up to 100), or the inactive ones by
   * cursor (`before`) with `LIMIT`. Whoever sees the channel sees them.
   */
  app.get('/api/v1/channels/:channelId/threads', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const query = listThreadsSchema.parse(request.query);

    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    // Only a server's text or voice channel has threads; a thread has none of its own.
    if (access.guildType !== 'server' || access.channel.type === 'thread') {
      throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    }
    await enforce(BUCKETS.threadList, session.userId.toString(), reply);
    return listThreads({
      parentId: access.channel.id,
      viewerId: session.userId,
      active: query.active === 'true',
      before: query.before === undefined ? undefined : BigInt(query.before),
      limit: query.limit,
    });
  });

  /** Follow (`PUT`) and unfollow (`DELETE`) a thread you see. Repeating it changes nothing. */
  for (const following of [true, false]) {
    const method = following ? app.put.bind(app) : app.delete.bind(app);
    method('/api/v1/channels/:channelId/members/@me', async (request, reply) => {
      const session = await requireSession(request);
      const { channelId } = channelParams.parse(request.params);

      const access = await requireConversationAccess(BigInt(channelId), session.userId);
      await enforce(BUCKETS.threadManage, session.userId.toString(), reply);
      await setFollowing(access, session.userId, following);
      return reply.status(204).send();
    });
  }
}

/**
 * `/api/v10`: threads (Klang 0.0.26, U19; Klang has public threads since 0.0.24, docs/02).
 * Starting one from a message or on its own, joining and leaving (Klang's "follow"), who follows
 * one, and the active and archived lists. Every action goes through the thread functions of
 * `/api/v1` (threads.ts) with the bot's access (`accessAs`: no verification level): the same
 * `CREATE_THREADS`, AutoMod on the name, caps, buckets and `THREAD_*` events as a person's.
 * Renaming, locking and deleting one go through `PATCH` and `DELETE /channels/{id}`
 * (routes-management.ts).
 *
 * Klang's "archived" is "inactive": 7 days without messages, computed on read, and back to
 * active when someone writes. So the archived list is the inactive one, newest first.
 */
import {
  archivedThreadsQuerySchema,
  apiIdSchema,
  hasGuildMembers,
  internalId,
  startThreadBodySchema,
  startThreadFromMessageBodySchema,
  threadMembersQuerySchema,
  toApiThread,
  toApiThreadMember,
} from '@klang/bot-api';
import { ErrorCode, fromTimestamp, threadNameSchema, type Thread } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError, UnknownMemberError } from '../errors.js';
import { requireConversationAccess, type ChannelAccess } from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { accessAs } from '../services/actor.js';
import {
  createStandaloneThread,
  createThreadFromMessage,
  listThreads,
  setFollowing,
} from '../threads.js';

import { botActor, botContext, botOf, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput } from './plugin.js';
import {
  activeThreadsIn,
  requireBotServer,
  threadFollowersOf,
  threadFollowsOf,
  threadOf,
} from './reads.js';

const guildParams = z.object({ id: apiIdSchema });
const channelParams = z.object({ channelId: apiIdSchema });
const messageParams = channelParams.extend({ messageId: apiIdSchema });
const memberParams = channelParams.extend({ userId: apiIdSchema });
const threadName = z.object({ name: threadNameSchema });

/** The bot's access to a channel, as the thread functions take it (no verification level). */
async function botAccess(request: FastifyRequest, channelId: bigint): Promise<ChannelAccess> {
  const actor = botActor(request);
  return accessAs(actor, await requireConversationAccess(channelId, actor.userId));
}

/** A thread as bots read it, with its channel's slowmode. */
function apiThread(thread: Thread, parent: ChannelAccess['channel'] | null) {
  return toApiThread(thread, { rateLimitPerUser: parent?.rateLimitPerUser });
}

/** The bot's own thread member objects for the threads it follows among these. */
async function ownMembers(request: FastifyRequest, threadIds: readonly bigint[]) {
  const follows = await threadFollowsOf(botActor(request).userId, threadIds);
  return follows.map((follow) =>
    toApiThreadMember({
      threadId: follow.threadId,
      userId: follow.userId,
      joinedAt: follow.createdAt,
    }),
  );
}

async function spendThreadBucket(
  request: FastifyRequest,
  reply: FastifyReply,
  bucket: (typeof BUCKETS)['threadCreate' | 'threadManage' | 'threadList'],
): Promise<void> {
  await botContext(request, reply).rateLimit(bucket, botActor(request).userId.toString());
}

export function registerThreadRoutes(app: FastifyInstance): void {
  /** Starting a thread from a message: the thread has the message's id (as in Discord). */
  app.post('/channels/:channelId/messages/:messageId/threads', async (request, reply) => {
    const { channelId, messageId } = apiInput(messageParams, request.params);
    const body = apiInput(startThreadFromMessageBodySchema, request.body);
    const { name } = apiInput(threadName, body);
    const access = await botAccess(request, BigInt(channelId));
    await spendThreadBucket(request, reply, BUCKETS.threadCreate);
    const thread = await createThreadFromMessage({
      access,
      messageId: BigInt(messageId),
      name,
      userId: botActor(request).userId,
      log: request.log,
    });
    return reply.status(201).send(apiThread(thread, access.channel));
  });

  /** Starting a thread on its own, with its notice in the channel (Klang's). */
  app.post('/channels/:channelId/threads', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const body = apiInput(startThreadBodySchema, request.body);
    const { name } = apiInput(threadName, body);
    const access = await botAccess(request, BigInt(channelId));
    await spendThreadBucket(request, reply, BUCKETS.threadCreate);
    const { thread } = await createStandaloneThread({
      access,
      name,
      userId: botActor(request).userId,
      log: request.log,
    });
    return reply.status(201).send(apiThread(thread, access.channel));
  });

  /**
   * Joining (`PUT`) and leaving (`DELETE`) a thread it sees: Klang's follow. Idempotent. Only
   * itself, as `@me` (which discord.js sends encoded, `%40me`: a parameter, not a fixed path) or
   * its own id: in Klang nobody adds or removes someone else (`50013`).
   */
  for (const following of [true, false]) {
    const route = following ? app.put.bind(app) : app.delete.bind(app);
    route('/channels/:channelId/thread-members/:userId', async (request, reply) => {
      const { channelId } = apiInput(channelParams, request.params);
      const { userId } = request.params as { userId: string };
      const actor = botActor(request);
      if (userId !== '@me' && internalId(userId) !== actor.userId) {
        throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
      }
      const access = await botAccess(request, BigInt(channelId));
      await spendThreadBucket(request, reply, BUCKETS.threadManage);
      await setFollowing(access, botActor(request).userId, following);
      return reply.status(204).send();
    });
  }

  /** Whether someone follows a thread: their thread member, or `10007`. */
  app.get('/channels/:channelId/thread-members/:userId', async (request, reply) => {
    const { channelId, userId } = apiInput(memberParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.users);
    const access = await botAccess(request, BigInt(channelId));
    if (access.channel.type !== 'thread') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    const [follow] = await threadFollowersOf(access.channel.id, {
      limit: 1,
      userId: BigInt(userId),
    });
    if (follow === undefined) throw new UnknownMemberError();
    return toApiThreadMember({
      threadId: follow.threadId,
      userId: follow.userId,
      joinedAt: follow.createdAt,
    });
  });

  /** Who follows a thread, by user id: with `GUILD_MEMBERS`, as in Discord (`50001` without). */
  app.get('/channels/:channelId/thread-members', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const query = apiInput(threadMembersQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.members);
    const access = await botAccess(request, BigInt(channelId));
    if (access.channel.type !== 'thread') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    if (!hasGuildMembers(botOf(request).principal.flags)) {
      throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
    }
    const followers = await threadFollowersOf(access.channel.id, {
      limit: query.limit,
      after: query.after === undefined ? undefined : BigInt(query.after),
    });
    return followers.map((follow) =>
      toApiThreadMember({
        threadId: follow.threadId,
        userId: follow.userId,
        joinedAt: follow.createdAt,
      }),
    );
  });

  /** The server's active threads the bot sees, and its own thread members among them. */
  app.get('/guilds/:id/threads/active', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const { data, view } = await requireBotServer(BigInt(id), botActor(request).userId);
    const visible = new Set(view.channels.map((channel) => channel.id));
    const parents = data.channels.filter(
      (row) => visible.has(row.id.toString()) && (row.type === 'text' || row.type === 'voice'),
    );
    const byId = new Map(parents.map((row) => [row.id, row]));
    const rows = await activeThreadsIn(parents.map((row) => row.id));
    return {
      threads: rows.map((row) =>
        toApiThread(threadOf(row), {
          rateLimitPerUser: row.parentId === null ? 0 : byId.get(row.parentId)?.rateLimitPerUser,
        }),
      ),
      members: await ownMembers(
        request,
        rows.map((row) => row.id),
      ),
    };
  });

  /**
   * A channel's archived (inactive) public threads, newest first, before an instant. Whoever sees
   * the channel sees them, as in the app.
   */
  app.get('/channels/:channelId/threads/archived/public', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const query = apiInput(archivedThreadsQuerySchema, request.query);
    const access = await botAccess(request, BigInt(channelId));
    if (access.guildType !== 'server' || access.channel.type === 'thread') {
      throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    }
    await spendThreadBucket(request, reply, BUCKETS.threadList);
    let before: bigint | undefined;
    if (query.before !== undefined) {
      try {
        before = fromTimestamp(Date.parse(query.before));
      } catch {
        // Before Klang's epoch: nothing is that old.
        return { threads: [], members: [], has_more: false };
      }
    }
    const list = await listThreads({
      parentId: access.channel.id,
      viewerId: botActor(request).userId,
      active: false,
      before,
      limit: query.limit,
    });
    return {
      threads: list.threads.map((thread) => apiThread(thread, access.channel)),
      members: await ownMembers(
        request,
        list.threads.map((thread) => BigInt(thread.id)),
      ),
      has_more: list.hasMore,
    };
  });
}

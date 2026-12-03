/**
 * `/api/v10`: a server, its channels (with the active threads the bot sees), its roles and its
 * members (docs/07, the 0.0.25 plan, point 3). What the bot sees is its view of the server, the
 * same one the gateway gives a person (`serverViewFor`): a channel it can't see doesn't exist.
 */
import {
  apiError,
  ApiJsonError,
  apiIdSchema,
  getGuildQuerySchema,
  guildIdContext,
  hasGuildMembers,
  toApiChannel,
  toApiGuild,
  toApiMember,
  toApiRole,
  toApiThread,
} from '@klang/bot-api';
import { ErrorCode } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../errors.js';
import { onlineCountIn } from '../online-count.js';
import { memberOf } from '../servers.js';

import { botOf, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput, BotApiResponseError } from './plugin.js';
import {
  activeThreadsIn,
  channelSource,
  guildSource,
  membersOf,
  overwritesOf,
  requireBotServer,
  roleSource,
  threadOf,
} from './reads.js';

const guildParams = z.object({ id: apiIdSchema });
const memberParams = guildParams.extend({ userId: apiIdSchema });

/** `GET /guilds/{id}/members`: up to 1000 by `after`, 1 by default, as in Discord. */
const listMembersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(1),
  after: apiIdSchema.optional(),
});

export function registerGuildRoutes(app: FastifyInstance): void {
  app.get('/guilds/:id', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const query = apiInput(getGuildQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const { data } = await requireBotServer(BigInt(id), botOf(request).principal.applicationId);
    const guild = toApiGuild(guildSource(data));
    if (!query.with_counts) return guild;
    return { ...guild, approximate_presence_count: await onlineCountIn(BigInt(id)) };
  });

  /**
   * Its channels the bot sees (and the categories that hold them), each with its overwrites
   * flattened (its category's under its own), then the active threads of its text channels.
   */
  app.get('/guilds/:id/channels', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const { data, view } = await requireBotServer(
      BigInt(id),
      botOf(request).principal.applicationId,
    );
    const visible = new Set(view.channels.map((channel) => channel.id));
    const rows = data.channels.filter((row) => visible.has(row.id.toString()));
    const parents = rows.flatMap((row) => (row.parentId === null ? [] : [row.parentId]));
    const [overwrites, threads] = await Promise.all([
      overwritesOf([...rows.map((row) => row.id), ...parents]),
      activeThreadsIn(rows.filter((row) => row.type === 'text').map((row) => row.id)),
    ]);
    const context = guildIdContext({ id, roles: view.roles });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return [
      ...rows.map((row) => toApiChannel(context, channelSource(row, overwrites))),
      ...threads.map((row) =>
        toApiThread(threadOf(row), {
          rateLimitPerUser: row.parentId === null ? 0 : byId.get(row.parentId)?.rateLimitPerUser,
        }),
      ),
    ];
  });

  app.get('/guilds/:id/roles', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const { data, view } = await requireBotServer(
      BigInt(id),
      botOf(request).principal.applicationId,
    );
    const context = guildIdContext({ id, roles: view.roles });
    return [...data.roles]
      .sort((a, b) => a.position - b.position)
      .map((row) => toApiRole(context, roleSource(row)));
  });

  /**
   * The member list: only with `GUILD_MEMBERS` switched on for the application (docs/12, 12.5),
   * as in Discord (`50001` without it).
   */
  app.get('/guilds/:id/members', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const query = apiInput(listMembersQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.members);
    const { principal } = botOf(request);
    const { view } = await requireBotServer(BigInt(id), principal.applicationId);
    if (!hasGuildMembers(principal.flags)) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
    const members = await membersOf(BigInt(id), {
      limit: query.limit,
      ...(query.after === undefined ? {} : { after: BigInt(query.after) }),
    });
    const context = guildIdContext({ id, roles: view.roles });
    return members.map((member) => toApiMember(context, member));
  });

  /** One member (no intent needed, as in Discord): `10007` if they aren't in it. */
  app.get('/guilds/:id/members/:userId', async (request, reply) => {
    const { id, userId } = apiInput(memberParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.users);
    const { view } = await requireBotServer(BigInt(id), botOf(request).principal.applicationId);
    const member = await memberOf(BigInt(id), BigInt(userId));
    if (member === null) {
      throw new BotApiResponseError(apiError(404, ApiJsonError.UNKNOWN_MEMBER, 'Unknown Member'));
    }
    return toApiMember(guildIdContext({ id, roles: view.roles }), member);
  });
}

/**
 * `/api/v10`: moderating a server (Klang 0.0.25, U19): kicking, banning and lifting bans, the
 * ban list, changing a member (nickname, roles, timeout), giving and taking a role, and deleting
 * messages in bulk. Every action goes through the moderation services (services/moderation.ts)
 * and the message services with the bot as the actor: the same permission, hierarchy, owner and
 * managed-role rules as a person's, plus the no-escalation rule when a bot gives a role (docs/04).
 *
 * `X-Audit-Log-Reason` (URL-encoded, up to 512 characters) goes to the audit log wherever Klang
 * keeps a reason: kicks, bans and unbans, timeouts and roles. A ban's is also the one the ban
 * list shows.
 */
import {
  apiError,
  ApiJsonError,
  apiIdSchema,
  auditLogReasonOf,
  banBodySchema,
  bulkDeleteBodySchema,
  guildIdContext,
  invalidFormBody,
  listBansQuerySchema,
  modifyMemberBodySchema,
  toApiBan,
  toApiMember,
  tooOldToBulkDelete,
} from '@klang/bot-api';
import { MAX_TIMEOUT, updateNicknameSchema } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { UnknownMemberError } from '../errors.js';
import { memberOf } from '../servers.js';
import { bulkDeleteMessagesAs } from '../services/messages.js';
import {
  banMemberAs,
  changeNicknameAs,
  getBanAs,
  kickMemberAs,
  listBansAs,
  requireServer,
  setMemberRoleAs,
  setMemberRolesAs,
  timeoutMemberAs,
  unbanMemberAs,
} from '../services/moderation.js';
import { assertCanTimeout } from '../timeout.js';

import { botActor, botContext, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput, BotApiResponseError } from './plugin.js';
import { everyoneRoleIdOf } from './reads.js';

const guildParams = z.object({ id: apiIdSchema });
const memberParams = guildParams.extend({ userId: apiIdSchema });
const memberRoleParams = memberParams.extend({ roleId: apiIdSchema });
const channelParams = z.object({ channelId: apiIdSchema });

/** A minute of leeway on the 28 days, for the bot's clock against ours. */
const CLOCK_LEEWAY_MS = 60_000;

function reasonOf(request: FastifyRequest): string | null {
  return auditLogReasonOf(request.headers['x-audit-log-reason']);
}

/** A member as bots read it, after a change: `10007` if they're no longer there. */
async function apiMember(guildId: bigint, userId: bigint) {
  const member = await memberOf(guildId, userId);
  if (member === null) throw new UnknownMemberError();
  const context = guildIdContext({
    id: guildId.toString(),
    roles: [{ id: await everyoneRoleIdOf(guildId), isEveryone: true }],
  });
  return toApiMember(context, member);
}

function bodyProblem(path: string, message: string): BotApiResponseError {
  return new BotApiResponseError(invalidFormBody([{ path: [path], code: 'custom', message }]));
}

/**
 * When a timeout ends, from Discord's `communication_disabled_until`: `null` lifts it, a moment
 * already past too, and more than 28 days ahead is a `50035`, as in Discord.
 */
function timeoutUntil(until: Date | null, now = Date.now()): Date | null {
  if (until === null || until.getTime() <= now) return null;
  if (until.getTime() - now > MAX_TIMEOUT * 1000 + CLOCK_LEEWAY_MS) {
    throw bodyProblem('communication_disabled_until', 'A timeout lasts 28 days at most.');
  }
  return until;
}

export function registerModerationRoutes(app: FastifyInstance): void {
  // --- Kicking, and changing a member ---

  app.delete('/guilds/:id/members/:userId', async (request, reply) => {
    const { id, userId } = apiInput(memberParams, request.params);
    await requireServer(BigInt(id));
    await kickMemberAs(botActor(request), BigInt(id), BigInt(userId), {
      reason: reasonOf(request),
    });
    return reply.status(204).send();
  });

  /**
   * Changing a member: its nickname (`MANAGE_NICKNAMES`, or `CHANGE_NICKNAME` for itself), its
   * whole list of roles (`MANAGE_ROLES`, each role given or taken checked alone) and its timeout
   * (`MODERATE_MEMBERS`). Applied in that order; the timeout's permission is checked before
   * anything changes. Answers the member as it ended up.
   */
  for (const self of [false, true]) {
    const path = self ? '/guilds/:id/members/@me' : '/guilds/:id/members/:userId';
    app.patch(path, async (request, reply) => {
      const { id } = apiInput(guildParams, request.params);
      const actor = botActor(request);
      const guildId = BigInt(id);
      const targetId = self ? actor.userId : BigInt(apiInput(memberParams, request.params).userId);
      const input = apiInput(modifyMemberBodySchema, request.body);
      const ctx = botContext(request, reply);
      const reason = reasonOf(request);
      await requireServer(guildId);

      const nick =
        input.nick === undefined ? undefined : apiInput(updateNicknameSchema, { nick: input.nick });
      const until =
        input.communicationDisabledUntil === undefined
          ? undefined
          : timeoutUntil(input.communicationDisabledUntil);
      // The bot only changes its own nickname at `@me` (Discord's `nick` there).
      if (self && (input.roles !== undefined || until !== undefined)) {
        throw bodyProblem('nick', 'Only the nickname changes at @me.');
      }
      if (until !== undefined) await assertCanTimeout(guildId, actor.userId, targetId);

      if (nick !== undefined) await changeNicknameAs(actor, guildId, targetId, nick.nick, ctx);
      if (input.roles !== undefined) {
        // `@everyone` (the guild's id) is nobody's to give or take: it's left out.
        const roles = input.roles.filter((role) => role !== id).map((role) => BigInt(role));
        await setMemberRolesAs(actor, guildId, targetId, roles, { reason });
      }
      if (until !== undefined) {
        await timeoutMemberAs(actor, guildId, targetId, until, ctx, { reason });
      }
      return apiMember(guildId, targetId);
    });
  }

  // --- One role ---

  for (const remove of [false, true]) {
    const route = remove ? app.delete.bind(app) : app.put.bind(app);
    route('/guilds/:id/members/:userId/roles/:roleId', async (request, reply) => {
      const { id, userId, roleId } = apiInput(memberRoleParams, request.params);
      await requireServer(BigInt(id));
      await setMemberRoleAs(botActor(request), BigInt(id), BigInt(userId), BigInt(roleId), remove, {
        reason: reasonOf(request),
      });
      return reply.status(204).send();
    });
  }

  // --- Bans ---

  app.get('/guilds/:id/bans', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const query = apiInput(listBansQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.bans);
    await requireServer(BigInt(id));
    const bans = await listBansAs(botActor(request), BigInt(id), {
      limit: query.limit,
      ...(query.before === undefined ? {} : { before: BigInt(query.before) }),
      ...(query.after === undefined ? {} : { after: BigInt(query.after) }),
    });
    return bans.map(({ ban, user }) => toApiBan({ reason: ban.reason, user }));
  });

  app.get('/guilds/:id/bans/:userId', async (request, reply) => {
    const { id, userId } = apiInput(memberParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.users);
    await requireServer(BigInt(id));
    const { ban, user } = await getBanAs(botActor(request), BigInt(id), BigInt(userId));
    return toApiBan({ reason: ban.reason, user });
  });

  /** Banning someone in the server, for good (Klang's bans with an end are the app's). */
  app.put('/guilds/:id/bans/:userId', async (request, reply) => {
    const { id, userId } = apiInput(memberParams, request.params);
    apiInput(banBodySchema, request.body);
    await requireServer(BigInt(id));
    await banMemberAs(botActor(request), BigInt(id), BigInt(userId), {
      reason: reasonOf(request),
      expiresAt: null,
    });
    return reply.status(204).send();
  });

  app.delete('/guilds/:id/bans/:userId', async (request, reply) => {
    const { id, userId } = apiInput(memberParams, request.params);
    await requireServer(BigInt(id));
    await unbanMemberAs(botActor(request), BigInt(id), BigInt(userId), {
      reason: reasonOf(request),
      requireBan: true,
    });
    return reply.status(204).send();
  });

  // --- Bulk delete ---

  /**
   * 2 to 100 messages of the channel, none older than 14 days on the bot's timeline (their
   * compatible ids: `tooOldToBulkDelete`), with `MANAGE_MESSAGES`. What isn't there is skipped.
   */
  app.post('/channels/:channelId/messages/bulk-delete', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const { messages } = apiInput(bulkDeleteBodySchema, request.body);
    if (messages.some((messageId) => tooOldToBulkDelete(messageId))) {
      throw new BotApiResponseError(
        apiError(
          400,
          ApiJsonError.TOO_OLD_TO_BULK_DELETE,
          'Only messages from the last 14 days can be deleted in bulk.',
        ),
      );
    }
    await bulkDeleteMessagesAs(
      botActor(request),
      BigInt(channelId),
      messages.map((messageId) => BigInt(messageId)),
      botContext(request, reply),
    );
    return reply.status(204).send();
  });
}

/**
 * `/api/v10`: the gateway's address, the bot itself, its application, other users, its servers
 * (and leaving one) and opening a DM (docs/07, the 0.0.25 plan, point 3).
 */
import {
  apiEditApplicationSchema,
  apiIdSchema,
  compatId,
  createDmBodySchema,
  gatewayBotInfo,
  gatewayInfo,
  IDENTIFY_DAILY_LIMIT,
  imageHash,
  interactionsUrlInvalid,
  listGuildsQuerySchema,
  permissionString,
  resolvedDiscordBits,
  toApiApplication,
  toApiGuildFeatures,
  toApiPrivateChannel,
  toApiUser,
} from '@klang/bot-api';
import { count, eq, schema, securityOf } from '@klang/db';
import { ErrorCode } from '@klang/shared';
import { botIdentifyDayKey, utcDayEnd } from '@klang/shared/server-only';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ensureVerifyKey } from '../app-signing-keys.js';
import { uninstallBot } from '../applications.js';
import { announceDm, describeFor } from '../conversation-events.js';
import { findOrCreateDirectMessage } from '../conversations.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import {
  InteractionsUrlError,
  assertSendableUrl,
  setInteractionsEndpoint,
} from '../interaction-http.js';
import { onlineCountIn } from '../online-count.js';
import { BUCKETS } from '../rate-limit.js';
import { publicUrlFor } from '../storage.js';
import { valkey } from '../valkey.js';

import { botActor, botContext, botOf, spendRead } from './context.js';
import { READ_BUCKETS, enforceRouteBucket } from './limits.js';
import { BotApiResponseError, apiInput } from './plugin.js';
import { botKnowsUser, botServers, publicUsersById } from './reads.js';

const userParams = z.object({ id: apiIdSchema });
const guildParams = z.object({ id: apiIdSchema });

/** The bot's user, its owner's and its server count: what its application says of itself. */
async function applicationOf(applicationId: bigint) {
  const [[row], [installed]] = await Promise.all([
    db.select().from(schema.applications).where(eq(schema.applications.id, applicationId)).limit(1),
    db
      .select({ total: count() })
      .from(schema.applicationInstallations)
      .where(eq(schema.applicationInstallations.applicationId, applicationId))
      .limit(1),
  ]);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  const [users, verifyKey] = await Promise.all([
    publicUsersById([row.id, row.ownerId]),
    // Made the first time it's asked for, like in the portal (0.0.26, app-signing-keys.ts).
    ensureVerifyKey(row),
  ]);
  const bot = users.get(row.id.toString());
  if (bot === undefined) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return toApiApplication({
    id: row.id.toString(),
    name: row.name,
    description: row.description,
    iconUrl: row.iconKey === null ? null : publicUrlFor(row.iconKey),
    flags: row.flags,
    bot,
    // An owner whose account is gone: the application still answers, with its bot as owner.
    owner: users.get(row.ownerId.toString()) ?? bot,
    guildCount: installed?.total ?? 0,
    verifyKey,
    interactionsEndpointUrl: row.interactionsEndpointUrl,
  });
}

/**
 * The `IDENTIFY`s left today: the bot gateway counts them per UTC day in Valkey
 * (`botIdentifyDayKey`, docs/03, the bot gateway, limits), and the count starts again at UTC
 * midnight. Without Valkey, the whole day.
 */
async function sessionStart(
  applicationId: bigint,
): Promise<{ remaining: number; resetAfterMs: number }> {
  const now = Date.now();
  const used = await valkey.get(botIdentifyDayKey(applicationId, now)).catch(() => null);
  const count = used === null ? 0 : Number.parseInt(used, 10);
  return {
    remaining: IDENTIFY_DAILY_LIMIT - (Number.isFinite(count) ? count : 0),
    resetAfterMs: utcDayEnd(now) - now,
  };
}

export function registerUserRoutes(app: FastifyInstance): void {
  /** Where to connect: no token needed, as in Discord. */
  app.get('/gateway', () => gatewayInfo(env.BOT_GATEWAY_PUBLIC_URL));

  /** The same, with one shard and the `IDENTIFY`s left (`max_concurrency: 1`). */
  app.get('/gateway/bot', async (request) =>
    gatewayBotInfo(
      env.BOT_GATEWAY_PUBLIC_URL,
      await sessionStart(botOf(request).principal.applicationId),
    ),
  );

  app.get('/users/@me', async (request) => {
    const botId = botOf(request).principal.applicationId;
    const user = (await publicUsersById([botId])).get(botId.toString());
    if (user === undefined) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    return toApiUser(user, { self: true });
  });

  /**
   * Someone by id: only who the bot shares a server or a DM with (docs/12, 1.4), and only what's
   * public. Anyone else is an unknown user.
   */
  app.get('/users/:id', async (request, reply) => {
    const { id } = apiInput(userParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.users);
    const botId = botOf(request).principal.applicationId;
    const userId = BigInt(id);
    if (!(await botKnowsUser(botId, userId))) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    const user = (await publicUsersById([userId])).get(id);
    if (user === undefined) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    return toApiUser(user);
  });

  /** discord.py asks for it when it starts; discord.js and JDA, for the owner and the flags. */
  app.get('/oauth2/applications/@me', (request) =>
    applicationOf(botOf(request).principal.applicationId),
  );
  app.get('/applications/@me', (request) => applicationOf(botOf(request).principal.applicationId));

  /**
   * Editing it (0.0.26, U5): only `interactions_endpoint_url`, with the portal's check (a signed
   * `PING` answers `PONG`, a badly signed one `401`) and the same bucket (10 checks every 10
   * minutes per application). A URL that fails is Discord's `50035` on that field.
   */
  app.patch('/applications/@me', async (request, reply) => {
    const body = apiInput(apiEditApplicationSchema, request.body ?? {});
    const applicationId = botOf(request).principal.applicationId;
    const raw = body.interactions_endpoint_url;
    if (raw !== undefined) {
      const url = raw === null || raw === '' ? null : raw;
      const [row] = await db
        .select({ id: schema.applications.id, verifyKey: schema.applications.verifyKey })
        .from(schema.applications)
        .where(eq(schema.applications.id, applicationId))
        .limit(1);
      if (!row) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
      try {
        if (url !== null) {
          assertSendableUrl(url);
          await enforceRouteBucket(reply, BUCKETS.interactionsUrlCheck, applicationId.toString());
        }
        await setInteractionsEndpoint(row, url);
      } catch (error) {
        if (error instanceof InteractionsUrlError) {
          throw new BotApiResponseError(interactionsUrlInvalid(error.check));
        }
        throw error;
      }
    }
    return applicationOf(applicationId);
  });

  /** Its servers, by id with a cursor (up to 200), with its permissions in each. */
  app.get('/users/@me/guilds', async (request, reply) => {
    const query = apiInput(listGuildsQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const botId = botOf(request).principal.applicationId;
    const servers = await botServers(botId, {
      ...(query.before === undefined ? {} : { before: BigInt(query.before) }),
      ...(query.after === undefined ? {} : { after: BigInt(query.after) }),
      limit: query.limit,
    });
    return Promise.all(
      servers.map(async ({ guild, permissions }) => ({
        id: compatId(guild.id),
        name: guild.name ?? '',
        icon: imageHash(guild.iconUrl),
        banner: imageHash(guild.bannerUrl),
        owner: false,
        permissions: permissionString(resolvedDiscordBits(permissions)),
        features: toApiGuildFeatures({
          iconUrl: guild.iconUrl,
          bannerUrl: guild.bannerUrl,
          ...securityOf(guild),
        }),
        ...(query.with_counts
          ? {
              approximate_member_count: guild.memberCount,
              approximate_presence_count: await onlineCountIn(guild.id),
            }
          : {}),
      })),
    );
  });

  /**
   * Leaving a server: its installation goes, with its managed role (`bot_remove` in the audit log,
   * by the bot itself), as when someone removes it from Integrations.
   */
  app.delete('/users/@me/guilds/:id', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const botId = botOf(request).principal.applicationId;
    const removed = await uninstallBot(BigInt(id), botId, { actorId: botId });
    if (!removed) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    return reply.status(204).send();
  });

  /**
   * Opening (or getting) the DM with someone: the bots' policy (docs/12, 11.4, in
   * `dmClosedReasonBetween`): only with whoever shares a server with it and allows it. Never a
   * group. Opening a new one spends the same bucket as a person's (`dmCreate`).
   */
  app.post('/users/@me/channels', async (request, reply) => {
    const { recipient_id: recipientId } = apiInput(createDmBodySchema, request.body);
    const actor = botActor(request);
    const ctx = botContext(request, reply);
    const dm = await findOrCreateDirectMessage(
      actor.userId,
      BigInt(recipientId),
      actor.account,
      () => ctx.rateLimit(BUCKETS.dmCreate, actor.userId.toString()),
    );
    await announceDm(dm, actor.userId);
    const view = await describeFor(dm, actor.userId);
    return toApiPrivateChannel({
      channelId: view.channelId,
      type: view.type,
      name: view.name,
      iconUrl: view.iconUrl,
      ownerId: view.ownerId,
      recipients: view.recipients,
      lastMessageId: view.lastMessageId ?? null,
    });
  });
}

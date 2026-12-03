/**
 * Importing a Discord server's structure from a template (docs/00; the rows in docs/09).
 *
 * - `GET /api/v1/discord-templates/:code`: the preview, what's going to be created and what
 *   isn't, already trimmed to a new server's plan caps.
 * - `POST /api/v1/discord-templates/:code/guilds` (`{ name }`): creating it. The same rules
 *   as creating a server (registered account, fewer than 100, 5 a day) and the same notice
 *   (`GUILD_CREATE` to the creator). What's created comes from the template read on the
 *   server (the preview's, in the cache), never from what the client sends.
 */
import { serverFor } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  DISCORD_TEMPLATE_CODE,
  ErrorCode,
  getEntitlements,
  MAX_ROLES_PER_GUILD,
  convertDiscordTemplate,
  importFromDiscordSchema,
  importPreview,
  type ImportLimits,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { db } from '../db.js';
import { fetchDiscordTemplate } from '../discord/templates.js';
import { ApiError } from '../errors.js';
import { publishToUser } from '../gateway.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { assertRoomForAnotherServer, importDiscordServer } from '../servers.js';
import { requireSession } from '../session.js';
import { countJoin } from '../stats/count.js';

const templateParams = z.object({ code: z.string().regex(DISCORD_TEMPLATE_CODE) });

/**
 * A freshly created server's caps: the plan without a tier (docs/06), which is the one it
 * has when born (in a self install, everyone's: docs/14), and any server's maximum roles
 * (`@everyone` included). Read when importing: the edition's plans are applied on starting.
 */
function importLimits(): ImportLimits {
  return { maxChannels: getEntitlements().maxChannels, maxRoles: MAX_ROLES_PER_GUILD };
}

/** Importing is creating a server: a guest can't (docs/00), and they're told why. */
function requireAccount(isAnonymous: boolean): void {
  if (isAnonymous) {
    throw new ApiError(ErrorCode.MISSING_ACCESS, 403, {
      account: 'Sign up to create servers.',
    });
  }
}

export function registerDiscordRoutes(app: FastifyInstance): void {
  app.get('/api/v1/discord-templates/:code', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = templateParams.parse(request.params);
    requireAccount(session.isAnonymous);

    await enforce(BUCKETS.discordTemplates, session.userId.toString(), reply);
    const template = await fetchDiscordTemplate(code);
    const limits = importLimits();
    return importPreview(convertDiscordTemplate(template, limits), limits);
  });

  app.post('/api/v1/discord-templates/:code/guilds', async (request, reply) => {
    const session = await requireSession(request);
    const { code } = templateParams.parse(request.params);
    const { name } = importFromDiscordSchema.parse(request.body);
    requireAccount(session.isAnonymous);

    // As when creating one: what can't happen, before the daily limit, so as not to spend it
    // for nothing. Reading the template also goes before (it usually comes from the preview's
    // cache), with the preview's bucket: a broken template doesn't spend one of the day's
    // servers.
    await assertRoomForAnotherServer(session.userId);
    await enforce(BUCKETS.discordTemplates, session.userId.toString(), reply);
    const template = await fetchDiscordTemplate(code);
    await enforce(BUCKETS.createGuild, session.userId.toString(), reply);

    const plan = convertDiscordTemplate(template, importLimits());
    const { guildId } = await importDiscordServer(session.userId, name, plan);
    countJoin(guildId);

    const view = await serverFor(db, guildId, session.userId);
    if (!view) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    await publishToUser(session.userId, GatewayEvent.GUILD_CREATE, view);
    return reply.status(201).send(view);
  });
}

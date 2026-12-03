/**
 * `/api/v10`: an application's commands (Klang 0.0.26, U2; docs/12, 6.1 and 12.9; docs/09, the
 * bots' section), global (`/applications/{app}/commands`) and of a server
 * (`/applications/{app}/guilds/{guild}/commands`), as Discord has them:
 *
 * - list (`with_localizations`), create (an upsert by name and type: `201`, or `200` when it
 *   updated one), the bulk `PUT` that replaces the scope, and one command's `GET`, `PATCH` (merged
 *   over the stored one and validated again) and `DELETE`;
 * - the command permissions of a server, **read only**: changing them needs a person's Bearer
 *   token in Discord, so a bot gets Discord's `20001`; in Klang they're changed in Integrations.
 *
 * Only the application's own token (`{app}` is its id, compatible or internal; anything else is
 * Discord's `20012`, and `@me` isn't an id: `50035`). A server's commands need the bot to be
 * installed there (`50001`). The reads spend `READ_BUCKETS.commands`; every write, the
 * application's `COMMAND_WRITE_BUCKET`.
 */
import {
  apiCommandInputSchema,
  apiCommandListSchema,
  apiError,
  ApiJsonError,
  apiIdSchema,
  discordLocaleFromHeader,
  listCommandsQuerySchema,
  toApiCommand,
  toApiCommandPermissions,
  toListedApiCommand,
} from '@klang/bot-api';
import type { Bucket, StoredCommand } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  commandPermissionsIn,
  commandVisibleIn,
  deleteCommand,
  editCommand,
  everyoneRoleOf,
  findCommand,
  listCommands,
  replaceCommands,
  requireInstalled,
  storedCommand,
  unknownCommand,
  upsertCommand,
  type CommandScope,
} from './commands.js';
import { botOf } from './context.js';
import { COMMAND_WRITE_BUCKET, enforceRouteBucket, READ_BUCKETS } from './limits.js';
import { apiInput, BotApiResponseError } from './plugin.js';

const appParams = z.object({ applicationId: apiIdSchema });
const appCommandParams = appParams.extend({ commandId: apiIdSchema });
const guildParams = appParams.extend({ guildId: apiIdSchema });
const guildCommandParams = guildParams.extend({ commandId: apiIdSchema });

/** A `PATCH` body: an object (each field is checked once merged). */
const patchBodySchema = z.record(z.string(), z.unknown());

function notThisApplication(): BotApiResponseError {
  return new BotApiResponseError(
    apiError(
      403,
      ApiJsonError.NOT_AUTHORIZED_ON_APPLICATION,
      'You are not authorized to perform this action on this application',
    ),
  );
}

/**
 * The scope of a request: `{app}` must be the token's application (`20012`), the bucket is spent,
 * and a server's commands need the bot installed there (`50001`).
 */
async function scopeOf(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly applicationId: string; readonly guildId?: string | undefined },
  bucket: Bucket,
): Promise<CommandScope> {
  const own = botOf(request).principal.applicationId;
  if (BigInt(params.applicationId) !== own) throw notThisApplication();
  await enforceRouteBucket(reply, bucket, own.toString());
  if (params.guildId === undefined) return { applicationId: own, guildId: null };
  const guildId = BigInt(params.guildId);
  await requireInstalled(own, guildId);
  return { applicationId: own, guildId };
}

/**
 * A `PATCH` over the stored command: its fields as a bot reads them, the body's on top (the type
 * and the id don't change), validated again as a whole. `dm_permission` without `contexts` decides
 * the contexts again, as it does when creating.
 */
function merged(stored: StoredCommand, body: Record<string, unknown>) {
  const patch: Record<string, unknown> = { ...body };
  delete patch['id'];
  delete patch['type'];
  const out: Record<string, unknown> = { ...toApiCommand(stored), ...patch, type: stored.type };
  if ('dm_permission' in patch && !('contexts' in patch)) out['contexts'] = null;
  return apiInput(apiCommandInputSchema, out);
}

export function registerCommandRoutes(app: FastifyInstance): void {
  for (const guild of [false, true]) {
    const base = guild
      ? '/applications/:applicationId/guilds/:guildId/commands'
      : '/applications/:applicationId/commands';
    const listParams = guild ? guildParams : appParams;
    const oneParams = guild ? guildCommandParams : appCommandParams;

    app.get(base, async (request, reply) => {
      const params = apiInput(listParams, request.params);
      const query = apiInput(listCommandsQuerySchema, request.query);
      const scope = await scopeOf(request, reply, params, READ_BUCKETS.commands);
      const locale = discordLocaleFromHeader(request.headers['x-discord-locale']);
      const rows = await listCommands(scope);
      return rows.map((row) =>
        toListedApiCommand(storedCommand(row), {
          withLocalizations: query.with_localizations,
          locale,
        }),
      );
    });

    app.post(base, async (request, reply) => {
      const params = apiInput(listParams, request.params);
      const scope = await scopeOf(request, reply, params, COMMAND_WRITE_BUCKET);
      const input = apiInput(apiCommandInputSchema, request.body);
      const { command, created } = await upsertCommand(scope, input);
      return reply.status(created ? 201 : 200).send(toApiCommand(command));
    });

    app.put(base, async (request, reply) => {
      const params = apiInput(listParams, request.params);
      const scope = await scopeOf(request, reply, params, COMMAND_WRITE_BUCKET);
      const inputs = apiInput(apiCommandListSchema, request.body);
      const commands = await replaceCommands(scope, inputs);
      return commands.map((command) => toApiCommand(command));
    });

    app.get(`${base}/:commandId`, async (request, reply) => {
      const params = apiInput(oneParams, request.params);
      const scope = await scopeOf(request, reply, params, READ_BUCKETS.commands);
      const command = await findCommand(scope, BigInt(params.commandId));
      if (command === null) throw unknownCommand();
      return toApiCommand(command);
    });

    app.patch(`${base}/:commandId`, async (request, reply) => {
      const params = apiInput(oneParams, request.params);
      const scope = await scopeOf(request, reply, params, COMMAND_WRITE_BUCKET);
      const body = apiInput(patchBodySchema, request.body ?? {});
      const command = await editCommand(scope, BigInt(params.commandId), (stored) =>
        merged(stored, body),
      );
      return toApiCommand(command);
    });

    app.delete(`${base}/:commandId`, async (request, reply) => {
      const params = apiInput(oneParams, request.params);
      const scope = await scopeOf(request, reply, params, COMMAND_WRITE_BUCKET);
      await deleteCommand(scope, BigInt(params.commandId));
      return reply.status(204).send();
    });
  }

  // --- A server's command permissions: read only ---

  const permissionsBase = '/applications/:applicationId/guilds/:guildId/commands';

  app.get(`${permissionsBase}/permissions`, async (request, reply) => {
    const params = apiInput(guildParams, request.params);
    const scope = await scopeOf(request, reply, params, READ_BUCKETS.commands);
    const guildId = BigInt(params.guildId);
    const [rows, everyone] = await Promise.all([
      commandPermissionsIn(scope.applicationId, guildId),
      everyoneRoleOf(guildId),
    ]);
    return toApiCommandPermissions(
      { guildId: guildId.toString(), everyoneRoleId: everyone },
      scope.applicationId.toString(),
      rows.map((row) => ({
        ...row,
        commandId: row.commandId.toString(),
        targetId: row.targetId.toString(),
      })),
    );
  });

  app.get(`${permissionsBase}/:commandId/permissions`, async (request, reply) => {
    const params = apiInput(guildCommandParams, request.params);
    const scope = await scopeOf(request, reply, params, READ_BUCKETS.commands);
    const guildId = BigInt(params.guildId);
    const commandId = BigInt(params.commandId);
    // The application's own id is "all its commands" (Discord's rule).
    if (
      commandId !== scope.applicationId &&
      !(await commandVisibleIn(scope.applicationId, guildId, commandId))
    ) {
      throw unknownCommand();
    }
    const [rows, everyone] = await Promise.all([
      commandPermissionsIn(scope.applicationId, guildId, commandId),
      everyoneRoleOf(guildId),
    ]);
    const [entry] = toApiCommandPermissions(
      { guildId: guildId.toString(), everyoneRoleId: everyone },
      scope.applicationId.toString(),
      rows.map((row) => ({
        ...row,
        commandId: row.commandId.toString(),
        targetId: row.targetId.toString(),
      })),
    );
    if (entry === undefined) {
      throw new BotApiResponseError(
        apiError(
          404,
          ApiJsonError.UNKNOWN_COMMAND_PERMISSIONS,
          'Unknown application command permissions',
        ),
      );
    }
    return entry;
  });

  /**
   * Changing them (one command's, and the old batch edit): Discord only takes a person's Bearer
   * token there, so a bot token is its `20001`. In Klang they're changed in Integrations (U8).
   */
  const botsCannot = () => {
    throw new BotApiResponseError(
      apiError(403, ApiJsonError.BOTS_CANNOT_USE, 'Bots cannot use this endpoint'),
    );
  };
  app.put(`${permissionsBase}/permissions`, botsCannot);
  app.put(`${permissionsBase}/:commandId/permissions`, botsCannot);
}

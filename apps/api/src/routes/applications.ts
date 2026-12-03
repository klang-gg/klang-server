/**
 * Applications and bots in `/api/v1` (Klang 0.0.25, U5; docs/09 bots and the public API for each
 * route's permission, validation and limit). The contract is `@klang/shared` (applications.ts);
 * the work, `../applications.ts`.
 *
 * - **Asking to join the beta** (`POST /users/@me/developer/requests`, U15): a registered account
 *   with a confirmed email, outside the list; the staff decides in the panel.
 * - **The portal** (`/applications…`, `/users/@me/developer…`): only the beta's list, a registered
 *   account and `BOTS_ENABLED` (403 `4090`), and each application only to its owner (404 `5080`
 *   otherwise, without saying which). Deleting your own works even after leaving the beta.
 * - **Installing** (`/oauth2/authorize`): the beta (N3), `MANAGE_GUILD` in a server, and every
 *   approved Discord bit has to be grantable by the installer (`assertNoEscalation`, `4001`).
 * - **Integrations › Bots** (`/guilds/:guildId/bots`): `MANAGE_GUILD`, beta or not: whoever runs a
 *   server always sees and removes its bots (docs/12, 1.4).
 * - **`GET /api/oauth2/authorize`**, outside `/api/v1`: what `generateInvite` of discord.js opens
 *   when its REST base is ours; it goes to the web's screen with the same query.
 */
import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  Permission,
  acceptDeveloperTermsSchema,
  authorizeInstallSchema,
  authorizeQuerySchema,
  confirmAvatarUploadSchema,
  createApplicationSchema,
  createBotBetaRequestSchema,
  createAvatarUploadSchema,
  deleteApplicationSchema,
  fromDiscordPermissions,
  putCommandPermissionsSchema,
  resetApplicationTokenSchema,
  setInteractionsEndpointSchema,
  snowflakeSchema,
  updateApplicationSchema,
  verificationRequestBodySchema,
  type ApplicationVerification,
  type CreatedApplication,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { requestVerification, verificationOf } from '../app-verification.js';
import {
  acceptDeveloperTerms,
  applicationForLink,
  applicationsOf,
  authorizeInfo,
  createApplication,
  deleteApplication,
  developerStatus,
  guildBot,
  guildBots,
  installBot,
  publicApplicationOf,
  requireApplication,
  requireDeveloper,
  requireLiveServer,
  resetApplicationToken,
  serializeApplication,
  setApplicationIcon,
  uninstallBot,
  updateApplication,
} from '../applications.js';
import { confirmApplicationIconUpload, createApplicationIconUpload } from '../avatars.js';
import { assertCanAskForBeta, createBetaRequest } from '../bot-beta-requests.js';
import { guildApplicationCommands, putCommandPermissions } from '../command-permissions.js';
import { confirmIdentity } from '../credentials.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { toWebHeaders } from '../http.js';
import { assertSendableUrl, setInteractionsEndpoint } from '../interaction-http.js';
import { acceptLanguageOf, localeOf } from '../locale.js';
import { requireGuildPermission } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { assertNoEscalation } from '../servers.js';
import { requireSession } from '../session.js';

const applicationParams = z.object({ applicationId: snowflakeSchema });
const userParams = z.object({ userId: snowflakeSchema });
const guildParams = z.object({ guildId: snowflakeSchema });
const guildBotParams = guildParams.extend({ applicationId: snowflakeSchema });
const guildCommandParams = guildBotParams.extend({ commandId: snowflakeSchema });

/** `MANAGE_GUILD` in a live server (not a DM or a group, whose owner has it too). */
async function requireServerManager(guildId: bigint, userId: bigint) {
  const access = await requireGuildPermission(guildId, userId, Permission.MANAGE_GUILD);
  await requireLiveServer(guildId);
  return access;
}

export function registerApplicationRoutes(app: FastifyInstance): void {
  // --- The beta and the terms ---

  /** Whether this account is in the beta: outside it, `developer: false` (the web hides it). */
  app.get('/api/v1/users/@me/developer', async (request) => {
    const session = await requireSession(request);
    return developerStatus(session.userId);
  });

  app.put('/api/v1/users/@me/developer/terms', async (request, reply) => {
    const session = await requireSession(request);
    const { version } = acceptDeveloperTermsSchema.parse(request.body);
    await requireDeveloper(session);
    await enforce(BUCKETS.applicationManage, session.userId.toString(), reply);
    await acceptDeveloperTerms(session.userId, version);
    return developerStatus(session.userId);
  });

  /**
   * Asking to join the beta (U15): a registered account with a confirmed email, outside the
   * list, one request at a time and, after a rejection, 30 days later. The staff answers it in
   * the panel; the person hears it in their bell. 5 a day per person.
   */
  app.post('/api/v1/users/@me/developer/requests', async (request, reply) => {
    const session = await requireSession(request);
    const { text, link } = createBotBetaRequestSchema.parse(request.body);
    await assertCanAskForBeta(session);
    await enforce(BUCKETS.botBetaRequest, session.userId.toString(), reply);
    return reply.status(201).send(await createBetaRequest(session.userId, { text, link }));
  });

  // --- The portal ---

  app.get('/api/v1/applications', async (request) => {
    const session = await requireSession(request);
    await requireDeveloper(session);
    return applicationsOf(session.userId);
  });

  app.post('/api/v1/applications', async (request, reply) => {
    const session = await requireSession(request);
    const body = createApplicationSchema.parse(request.body);
    await requireDeveloper(session);
    await enforce(BUCKETS.applicationManage, session.userId.toString(), reply);

    const { row, token } = await createApplication(session.userId, body);
    const created: CreatedApplication = { application: await serializeApplication(row), token };
    return reply.status(201).send(created);
  });

  app.get('/api/v1/applications/:applicationId', async (request) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    await requireDeveloper(session);
    return serializeApplication(await requireApplication(BigInt(applicationId), session.userId));
  });

  /**
   * Editing it. Past 100 servers (Klang 0.0.30), turning on a privileged intent the staff hasn't
   * reviewed is 403 `APPLICATION_INTENT_REVIEW_REQUIRED` (4114).
   */
  app.patch('/api/v1/applications/:applicationId', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const body = updateApplicationSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    await enforce(BUCKETS.applicationManage, session.userId.toString(), reply);
    return serializeApplication(await updateApplication(row, body));
  });

  /**
   * The interactions URL (0.0.26, U5; docs/12, 6.2): saved only if it passes Discord's check (a
   * signed `PING` answers `PONG`, a badly signed one `401`), otherwise `400`
   * `INTERACTIONS_URL_INVALID` with the part that failed. `null` (or `''`): back to the bot
   * gateway. Only the owner, in the beta; 10 checks every 10 minutes per application.
   */
  app.put('/api/v1/applications/:applicationId/interactions-endpoint', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const { url } = setInteractionsEndpointSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    await enforce(BUCKETS.applicationManage, session.userId.toString(), reply);
    if (url !== null) {
      assertSendableUrl(url);
      await enforce(BUCKETS.interactionsUrlCheck, row.id.toString(), reply);
    }
    const stored = await setInteractionsEndpoint(row, url);
    return serializeApplication({ ...row, interactionsEndpointUrl: stored });
  });

  /**
   * Deleting it, typing its name. Only the owner, but also after leaving the beta: what's yours
   * you can always delete.
   */
  app.delete('/api/v1/applications/:applicationId', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const { name } = deleteApplicationSchema.parse(request.body ?? {});
    const row = await requireApplication(BigInt(applicationId), session.userId);
    if (name.trim().toLowerCase() !== row.name.trim().toLowerCase()) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        name: 'Type the application’s name to delete it.',
      });
    }
    await enforce(BUCKETS.applicationManage, session.userId.toString(), reply);
    await deleteApplication(row, session.userId);
    return reply.status(204).send();
  });

  // --- The verification (Klang 0.0.28, D.10) ---

  /** Where the request stands and what's missing before asking. Only the owner, in the beta. */
  app.get(
    '/api/v1/applications/:applicationId/verification',
    async (request): Promise<ApplicationVerification> => {
      const session = await requireSession(request);
      const { applicationId } = applicationParams.parse(request.params);
      await requireDeveloper(session);
      return verificationOf(await requireApplication(BigInt(applicationId), session.userId));
    },
  );

  /**
   * Asking (Q3): the privacy policy and the terms, and what each privileged intent is for. The
   * owner with a confirmed email and 2FA, the application with a description (400 `4110`, with
   * `details.missing`); not while one is pending (`4111`). The staff reviews it in the panel. 10
   * a day per person. Once verified (Klang 0.0.30), the body can be only the privileged intents
   * to review (`intentReviewRequestSchema`); with none it doesn't have reviewed, `4112`.
   */
  app.post('/api/v1/applications/:applicationId/verification', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const body = verificationRequestBodySchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    await enforce(BUCKETS.verificationRequest, session.userId.toString(), reply);
    const asked = await requestVerification(row, body);
    return reply.status(201).send(await verificationOf(asked));
  });

  /** Asks for permission to upload the icon (the bot's avatar too). Same path as an avatar. */
  app.post('/api/v1/applications/:applicationId/icon', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const { format, size } = createAvatarUploadSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    await enforce(BUCKETS.upload, session.userId.toString(), reply);
    return createApplicationIconUpload(row.id, format, size);
  });

  /** Checks what was really uploaded and, only then, sets it. */
  app.put('/api/v1/applications/:applicationId/icon', async (request) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const { key } = confirmAvatarUploadSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    const finalKey = await confirmApplicationIconUpload(row.id, key);
    return serializeApplication(await setApplicationIcon(row, finalKey));
  });

  /**
   * A new token, shown once: the password and, with 2FA, the code. The old one stops working at
   * once, in `/api/v10` and in the bot gateway. 5 a day per application.
   */
  app.post('/api/v1/applications/:applicationId/bot/reset-token', async (request, reply) => {
    const session = await requireSession(request);
    const { applicationId } = applicationParams.parse(request.params);
    const input = resetApplicationTokenSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await requireApplication(BigInt(applicationId), session.userId);
    await enforce(BUCKETS.applicationTokenReset, row.id.toString(), reply);

    const [owner] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, session.userId))
      .limit(1);
    if (owner?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    await confirmIdentity(owner, input, toWebHeaders(request));

    const token = await resetApplicationToken(row);
    const created: CreatedApplication = { application: await serializeApplication(row), token };
    return created;
  });

  /** What a bot's profile shows of its application (public). 404 if the user isn't a bot. */
  app.get('/api/v1/users/:userId/application', async (request) => {
    await requireSession(request);
    const { userId } = userParams.parse(request.params);
    return publicApplicationOf(BigInt(userId));
  });

  // --- Installing ---

  app.get('/api/v1/oauth2/authorize', async (request) => {
    const session = await requireSession(request);
    const query = authorizeQuerySchema.parse(request.query);
    await requireDeveloper(session);
    return authorizeInfo(session.userId, query);
  });

  app.post('/api/v1/oauth2/authorize', async (request, reply) => {
    const session = await requireSession(request);
    const body = authorizeInstallSchema.parse(request.body);
    await requireDeveloper(session);
    const row = await applicationForLink(body.clientId);
    if (row.suspendedAt !== null) throw new ApiError(ErrorCode.APPLICATION_SUSPENDED, 403);
    const guildId = BigInt(body.guildId);
    const access = await requireServerManager(guildId, session.userId);

    // Every bit given to the bot's role, the installer has (docs/04, "Instalar no escala").
    const discordPermissions = BigInt(body.permissions);
    assertNoEscalation(access.permissions, fromDiscordPermissions(discordPermissions));
    await enforce(BUCKETS.botInstall, session.userId.toString(), reply);

    const { created } = await installBot({
      row,
      guildId,
      installerId: session.userId,
      discordPermissions,
    });
    return reply.status(created ? 201 : 200).send(await guildBot(guildId, row.id));
  });

  /**
   * The link opened against the API (`generateInvite` of discord.js builds it from its REST
   * base): to the web's screen, with the same query. Nothing is read or checked here.
   */
  app.get('/api/oauth2/authorize', async (request, reply) => {
    const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
    return reply.redirect(`${env.WEB_ORIGIN.replace(/\/+$/, '')}/oauth2/authorize${query}`, 302);
  });

  // --- Settings › Integrations › Bots ---

  app.get('/api/v1/guilds/:guildId/bots', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await requireServerManager(BigInt(guildId), session.userId);
    return guildBots(BigInt(guildId));
  });

  /** Removing it, with one click: the member, its managed role and the installation. */
  app.delete('/api/v1/guilds/:guildId/bots/:applicationId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, applicationId } = guildBotParams.parse(request.params);
    await requireServerManager(BigInt(guildId), session.userId);
    await enforce(BUCKETS.botInstall, session.userId.toString(), reply);

    const removed = await uninstallBot(BigInt(guildId), BigInt(applicationId), {
      actorId: session.userId,
    });
    if (!removed) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
    return reply.status(204).send();
  });

  // --- Settings › Integrations › a bot › Commands (0.0.26, U8) ---

  /** Its commands here and who can use each one, in the person's language. `MANAGE_GUILD`. */
  app.get('/api/v1/guilds/:guildId/applications/:applicationId/commands', async (request) => {
    const session = await requireSession(request);
    const { guildId, applicationId } = guildBotParams.parse(request.params);
    const access = await requireServerManager(BigInt(guildId), session.userId);
    return guildApplicationCommands({
      guildId: BigInt(guildId),
      applicationId: BigInt(applicationId),
      permissions: access.permissions,
      language: await localeOf(session.userId, acceptLanguageOf(request.headers)),
    });
  });

  /**
   * Replaces who can use a command (`:commandId`, or the application's id for all its commands):
   * `MANAGE_GUILD` and meeting the command's own requirement (docs/04, "Comandos de apps").
   */
  app.put(
    '/api/v1/guilds/:guildId/applications/:applicationId/commands/:commandId/permissions',
    async (request, reply) => {
      const session = await requireSession(request);
      const { guildId, applicationId, commandId } = guildCommandParams.parse(request.params);
      const body = putCommandPermissionsSchema.parse(request.body);
      const access = await requireServerManager(BigInt(guildId), session.userId);
      await enforce(BUCKETS.commandPermissions, session.userId.toString(), reply);
      const entries = await putCommandPermissions({
        guildId: BigInt(guildId),
        applicationId: BigInt(applicationId),
        commandId: BigInt(commandId),
        actorId: session.userId,
        permissions: access.permissions,
        entries: body.permissions,
      });
      return { commandId, entries };
    },
  );
}

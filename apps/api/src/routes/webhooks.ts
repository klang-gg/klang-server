/**
 * Incoming webhooks (Klang 0.0.23, docs/02, incoming webhooks; docs/09 for each route's
 * permission, validation and limit).
 *
 * Two kinds of route:
 *
 * - **Managing** (`/api/v1`, with a session): list, create, edit, regenerate the token,
 *   delete and set the avatar. `MANAGE_WEBHOOKS` in the webhook's channel (and in the
 *   destination when moving it; `MENTION_EVERYONE` to let it mention `@everyone`). The URL,
 *   with the token, only travels in these responses.
 * - **Executing** (`/api/webhooks/:id/:token`, outside `/api/v1`): no session, no cookies, no
 *   CORS. The token is the only authorization, as in Discord, and the body and the responses
 *   are Discord's so that pasting a Discord URL's Klang twin works. A missing webhook and a
 *   wrong token are the same 404. The token never reaches the logs: the request logger and
 *   Sentry write the path as `/api/webhooks/:id/***` (`redactUrlTokens`, @klang/shared).
 *   Since 0.0.24, `?thread_id=` points them at one of the channel's threads (docs/02, webhooks
 *   in threads), through the same message path as a person's message there.
 * - **An application's, with an interaction's token** (0.0.26, U6): the same paths, the id being
 *   the application's and the token an interaction's (96 characters, a webhook's has 64). Each
 *   route hands those to interaction-webhooks.ts first, by the token's shape alone.
 */
import {
  WEBHOOK_BODY_MAX_BYTES,
  auditLogReasonOf,
  modifyWebhookWithTokenBodySchema,
  toApiAttachment,
  toApiWebhook,
} from '@klang/bot-api';
import { planOf } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MessageFlag,
  cleanRichEmbeds,
  confirmAvatarUploadSchema,
  createAvatarUploadSchema,
  createWebhookSchema,
  embedsSuppressed,
  fromAnyId,
  getEntitlements,
  githubEventToEmbeds,
  httpsImageUrl,
  snowflakeSchema,
  toCompatId,
  toDiscordEmbed,
  updateWebhookSchema,
  webhookEditMessageSchema,
  webhookExecuteQuerySchema,
  webhookThreadQuerySchema,
  webhookExecuteSchema,
  webhookNameProblem,
  type Bucket,
  type Message,
  type MessageWebhook,
} from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { acceptMultipartBodies, receiveBody, type UploadPolicy } from '../attachment-uploads.js';
import { automodFor, enforceAutomod, messageTextForAutomod } from '../automod/check.js';
import { confirmWebhookAvatarUpload, createWebhookAvatarUpload } from '../avatars.js';
import { exactJsonContentType, sendBotApiError } from '../bot-rest/plugin.js';
import { attachmentRequestsOf, editChanges, namedUploads } from '../bot-rest/uploads.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToConversation } from '../gateway.js';
import {
  deleteInteractionMessage,
  editInteractionMessage,
  executeFollowUp,
  getApplicationWebhook,
  getInteractionMessage,
  isInteractionToken,
} from '../interaction-webhooks.js';
import { entitlementsInGuild } from '../limits.js';
import { scheduleLinkPreviews } from '../link-previews/index.js';
import { resolveWebhookMentions } from '../mentions.js';
import { deleteWebhookMessage, editWebhookMessage } from '../messages.js';
import { refreshExcerpts } from '../notifications.js';
import type { ChannelAccess } from '../permissions.js';
import { BUCKETS, enforce, ipSubject } from '../rate-limit.js';
import { inBackground, sendMessage } from '../send-message.js';
import { requestContext, userActor } from '../services/actor.js';
import {
  createWebhookAs,
  deleteWebhookAs,
  listChannelWebhooksAs,
  listGuildWebhooksAs,
  manageableWebhook,
  deleteWebhookWithToken,
  updateWebhookAs,
  updateWebhookWithToken,
} from '../services/webhooks.js';
import { requireSession } from '../session.js';
import {
  findByToken,
  regenerateWebhookToken,
  serializeWebhook,
  serializeWebhooks,
  setWebhookAvatar,
  webhookAuthorOf,
  webhookAvatarUrl,
  webhookUrl,
  webhookChannel,
  webhookThread,
  type WebhookRow,
} from '../webhooks.js';

const channelParams = z.object({ channelId: snowflakeSchema });
const guildParams = z.object({ guildId: snowflakeSchema });
const webhookParams = z.object({ webhookId: snowflakeSchema });
/** Executing: read as text and checked by `findByToken` (a malformed one is the same 404). */
const tokenParams = z.object({ webhookId: z.string().max(32), token: z.string().max(128) });
const tokenMessageParams = tokenParams.extend({ messageId: z.string().max(32) });

/** How big a GitHub delivery may be: a push with many commits weighs more than a message. */
const GITHUB_BODY_LIMIT = 4 * 1024 * 1024;

// --- Managing ---

/**
 * The managing routes: their checks (`MANAGE_WEBHOOKS` in the channel, and in the destination when
 * moving it; `MENTION_EVERYONE` to let it mention `@everyone`), the bucket and the writing live in
 * services/webhooks.ts, shared with `/api/v10` (0.0.28, U6).
 */
function registerManagementRoutes(app: FastifyInstance): void {
  app.get('/api/v1/channels/:channelId/webhooks', async (request) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    return serializeWebhooks(await listChannelWebhooksAs(userActor(session), BigInt(channelId)));
  });

  /** The server's, only in the channels where the requester has `MANAGE_WEBHOOKS`. */
  app.get('/api/v1/guilds/:guildId/webhooks', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    return serializeWebhooks(await listGuildWebhooksAs(userActor(session), BigInt(guildId)));
  });

  app.post('/api/v1/channels/:channelId/webhooks', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const body = createWebhookSchema.parse(request.body);
    const row = await createWebhookAs(
      userActor(session),
      BigInt(channelId),
      { name: body.name },
      requestContext(request, reply),
    );
    return reply.status(201).send(await serializeWebhook(row));
  });

  app.patch('/api/v1/webhooks/:webhookId', async (request, reply) => {
    const session = await requireSession(request);
    const { webhookId } = webhookParams.parse(request.params);
    const body = updateWebhookSchema.parse(request.body);
    const updated = await updateWebhookAs(
      userActor(session),
      BigInt(webhookId),
      body,
      requestContext(request, reply),
    );
    return serializeWebhook(updated);
  });

  /** A new token: the old URL stops working right away. */
  app.post('/api/v1/webhooks/:webhookId/token', async (request, reply) => {
    const session = await requireSession(request);
    const { webhookId } = webhookParams.parse(request.params);
    const { row } = await manageableWebhook(userActor(session), BigInt(webhookId));
    await enforce(BUCKETS.webhookManage, session.userId.toString(), reply);
    return serializeWebhook(await regenerateWebhookToken(row, session.userId));
  });

  app.delete('/api/v1/webhooks/:webhookId', async (request, reply) => {
    const session = await requireSession(request);
    const { webhookId } = webhookParams.parse(request.params);
    await deleteWebhookAs(userActor(session), BigInt(webhookId), requestContext(request, reply));
    return reply.status(204).send();
  });

  /** Asks to upload its avatar: the same path as a group's icon. */
  app.post('/api/v1/webhooks/:webhookId/avatar/upload', async (request, reply) => {
    const session = await requireSession(request);
    const { webhookId } = webhookParams.parse(request.params);
    const { format, size } = createAvatarUploadSchema.parse(request.body);
    const { row } = await manageableWebhook(userActor(session), BigInt(webhookId));
    await enforce(BUCKETS.upload, session.userId.toString(), reply);
    return createWebhookAvatarUpload(row.id, format, size);
  });

  /** Checks what was really uploaded and only then sets it (it's editing: `webhook-manage`). */
  app.put('/api/v1/webhooks/:webhookId/avatar', async (request, reply) => {
    const session = await requireSession(request);
    const { webhookId } = webhookParams.parse(request.params);
    const { key } = confirmAvatarUploadSchema.parse(request.body);
    const { row } = await manageableWebhook(userActor(session), BigInt(webhookId));
    await enforce(BUCKETS.webhookManage, session.userId.toString(), reply);
    const avatarKey = await confirmWebhookAvatarUpload(row.id, key);
    return serializeWebhook(await setWebhookAvatar(row, avatarKey, session.userId));
  });
}

// --- Executing (Discord's shape) ---

/**
 * A bucket with Discord's 429: `retry_after` (seconds) and `global: false` in the body and the
 * `Retry-After` header, which is what Discord's libraries read to slow down. False if the
 * response has already been sent.
 */
async function withinLimit(reply: FastifyReply, bucket: Bucket, subject: string): Promise<boolean> {
  try {
    await enforce(bucket, subject, reply);
    return true;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    const retryAfter = (error.details as { retryAfterSeconds?: number } | undefined)
      ?.retryAfterSeconds;
    const seconds = typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : 1;
    reply.header('retry-after', String(Math.ceil(seconds)));
    reply.header('x-ratelimit-reset-after', String(seconds));
    reply.header('x-ratelimit-scope', 'shared');
    await reply.status(429).send({
      code: error.code,
      message: error.message,
      retry_after: seconds,
      global: false,
    });
    return false;
  }
}

/**
 * A URL that points to no webhook. Thrown, so that each base answers it in its own codes
 * (`registerExecuteRoutes`): Klang's `5070` under `/api/webhooks`, Discord's `10015` under the
 * bots' `/api/v10` and `/api/v9`.
 */
function unknownWebhook(): never {
  throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
}

/**
 * The webhook a URL points to, already within its limits, or null with a 429 sent (the IP's
 * `webhook-invalid` bucket after a miss, or the webhook's or the channel's). A miss throws the
 * same 404 for a missing webhook and a wrong token (`unknownWebhook`).
 */
async function webhookFromUrl(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly webhookId: string; readonly token: string },
): Promise<WebhookRow | null> {
  const row = await findByToken(params.webhookId, params.token);
  if (row === null) {
    if (!(await withinLimit(reply, BUCKETS.webhookInvalid, ipSubject(request)))) return null;
    unknownWebhook();
  }
  if (!(await withinLimit(reply, BUCKETS.webhookExecute, row.id.toString()))) return null;
  if (!(await withinLimit(reply, BUCKETS.webhookChannel, row.channelId.toString()))) return null;
  return row;
}

/**
 * The webhook a URL points to, to change or delete it with its token (0.0.28): the same 404 as
 * publishing for a wrong one, and the managing bucket (`webhook-manage`) per webhook.
 */
async function webhookToManage(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly webhookId: string; readonly token: string },
): Promise<WebhookRow | null> {
  const row = await findByToken(params.webhookId, params.token);
  if (row === null) {
    if (!(await withinLimit(reply, BUCKETS.webhookInvalid, ipSubject(request)))) return null;
    unknownWebhook();
  }
  if (!(await withinLimit(reply, BUCKETS.webhookManage, `webhook:${row.id.toString()}`))) {
    return null;
  }
  return row;
}

/** A webhook as its token's routes give it back: Discord's object, without who created it. */
function tokenWebhook(row: WebhookRow, token: string) {
  return toApiWebhook({
    id: row.id.toString(),
    guildId: row.guildId.toString(),
    channelId: row.channelId.toString(),
    name: row.name,
    avatarUrl: webhookAvatarUrl(row),
    creator: null,
    token,
    url: webhookUrl(row.id, token),
  });
}

/** The channel it publishes to, or the same 404: deleted, or no longer a text channel. */
async function publishingChannel(row: WebhookRow) {
  const channel = await webhookChannel(row);
  if (channel === null) throw new ApiError(ErrorCode.UNKNOWN_WEBHOOK, 404);
  return channel;
}

type ChannelRow = ChannelAccess['channel'];

/**
 * Where a webhook's message goes, or is (docs/02, webhooks in threads): its channel or, with
 * `?thread_id=`, one of that channel's threads (`thread`, with its row and its channel's, as
 * `sendMessage` takes it). Both rows at once, by their primary keys.
 */
interface Destination {
  /** The channel the message is in: the webhook's, or the thread. */
  readonly channel: ChannelRow;
  readonly thread: { readonly row: ChannelRow; readonly parent: ChannelRow } | null;
}

async function destinationOf(row: WebhookRow, threadId: string | undefined): Promise<Destination> {
  // `?thread_id=` takes the internal id (0.0.24's URLs) and the compatible one (docs/12, 11.1);
  // what isn't an id finds no thread, the same 404.
  const lookup =
    threadId === undefined ? null : webhookThread(row, fromAnyId(BigInt(threadId)) ?? -1n);
  // Awaited below, after the channel: a webhook whose channel is gone (its threads with it) is
  // the webhook's 404, never "unknown channel", whichever query answers first.
  void lookup?.catch(() => undefined);
  const channel = await publishingChannel(row);
  const thread = await lookup;
  return thread === null
    ? { channel, thread: null }
    : { channel: thread, thread: { row: thread, parent: channel } };
}

/**
 * Writing in a locked thread needs `MANAGE_THREADS` (docs/04), which a webhook never has: the
 * same `THREAD_LOCKED` a person gets, so the integration's log says why.
 */
function assertWritable(destination: Destination): void {
  if (destination.thread?.row.locked === true) throw new ApiError(ErrorCode.THREAD_LOCKED, 403);
}

/**
 * The access a webhook has in its channel (or thread), for the AutoMod: none of a member's (no
 * roles, no permissions), so no exemption applies but the channel's; the AutoMod checks it like
 * anyone. In a thread, its channel's exemptions, as for a person.
 */
function webhookAccess(row: WebhookRow, destination: Destination): ChannelAccess {
  return {
    channel: destination.channel,
    parent: destination.thread?.parent ?? null,
    guildId: row.guildId,
    guildType: 'server',
    permissions: 0n,
    member: { userId: '0', roles: [] },
    dmClosed: null,
    reopenDmWith: null,
    verification: null,
  };
}

/**
 * What a webhook may upload (0.0.27, U7): the server's plan (docs/06), per file and per message,
 * counted in the storage of whoever created it (docs/15: a webhook isn't an account, and its
 * files are that person's cost). One whose creator is gone takes no files (its messages still go).
 */
function webhookUploadPolicy(row: WebhookRow): () => Promise<UploadPolicy> {
  return async () => {
    const creatorId = row.creatorId;
    if (creatorId === null) {
      unsupported({ files: 'This webhook’s creator is gone: it can’t take files.' });
    }
    const [limits, plan] = await Promise.all([
      entitlementsInGuild(row.guildId, null),
      planOf(db, creatorId),
    ]);
    return {
      uploaderId: creatorId,
      maxStorageBytes: getEntitlements(null, plan).maxStorageBytes,
      maxFileBytes: limits.maxUploadBytes,
      maxTotalBytes: limits.maxUploadBytes,
    };
  };
}

function webhookUpload(row: WebhookRow, reply: FastifyReply) {
  return { uploader: `webhook:${String(row.id)}`, policy: webhookUploadPolicy(row), reply };
}

/** An internal id as it goes out of these routes since 0.0.25: the compatible one (docs/12, 11.1). */
function outId(id: string): string {
  return toCompatId(BigInt(id)).toString();
}

/**
 * A message as Discord's API returns it (snake_case): what the libraries read with `?wait=true`.
 * Its ids are the compatible ones (0.0.25); editing or deleting it takes either.
 */
function toDiscordMessage(message: Message): Record<string, unknown> {
  const webhook = message.webhook;
  return {
    id: outId(message.id),
    type: 0,
    content: message.content,
    channel_id: outId(message.channelId),
    guild_id: outId(message.guildId),
    author: {
      id: outId(webhook?.id ?? '0'),
      username: webhook?.name ?? '',
      avatar: null,
      discriminator: '0000',
      global_name: null,
      bot: true,
    },
    attachments: message.attachments.map(toApiAttachment),
    embeds: (message.richEmbeds ?? []).map(toDiscordEmbed),
    mentions: message.mentionUserIds.map((id) => ({ id: outId(id) })),
    mention_roles: message.mentionRoleIds.map(outId),
    mention_everyone: message.mentionsEveryone,
    pinned: message.pinnedAt !== null,
    tts: false,
    timestamp: message.createdAt,
    edited_timestamp: message.editedAt,
    flags: message.flags & MessageFlag.SUPPRESS_EMBEDS,
    components: [],
    webhook_id: webhook === undefined ? null : outId(webhook.id),
  };
}

/** Who this message says it's from: `username` and `avatar_url` if they're valid; otherwise, the webhook's. */
function authorFor(
  row: WebhookRow,
  body: {
    readonly username?: string | null | undefined;
    readonly avatar_url?: string | null | undefined;
  },
): MessageWebhook {
  const own = webhookAuthorOf(row);
  const username = body.username?.trim();
  // A name that isn't valid isn't an error (Discord gives a 400): the webhook's name is used,
  // so the integration doesn't break (docs/02, the name).
  const name =
    username !== undefined && webhookNameProblem(username) === null ? username : own.name;
  const avatarUrl = httpsImageUrl(body.avatar_url) ?? webhookAvatarUrl(row);
  return { id: own.id, name, avatarUrl };
}

function unsupported(details: Record<string, string>): never {
  throw new ApiError(ErrorCode.WEBHOOK_UNSUPPORTED_REQUEST, 400, details);
}

function registerExecuteRoutes(app: FastifyInstance, base: string): void {
  // Their own body parsers, encapsulated in this plugin: a form can reach these routes and
  // no other one (a cross-site form needs no preflight, and the rest of the API only takes
  // JSON). GitHub's form encoding is answered with what to choose instead.
  void app.register((instance, _options, done) => {
    // `application/json` exactly, as Discord sends it: discord.py reads anything else as text.
    instance.addHook('onSend', exactJsonContentType);
    // Under the bots' bases, errors in Discord's codes, as in the rest of `/api/v10` (a wrong
    // token is `10015`, a body that isn't valid `50035`): libraries compare the code, not the
    // status. `/api/webhooks`, the URL people paste, keeps Klang's, as its docs page says.
    if (base !== '/api/webhooks') instance.setErrorHandler(sendBotApiError);
    // A form (`payload_json` and, since 0.0.27, its files) stays a stream: the routes read it
    // as it arrives (attachment-uploads.ts).
    acceptMultipartBodies(instance);
    instance.addContentTypeParser('application/x-www-form-urlencoded', (_request, _body, next) => {
      next(
        new ApiError(ErrorCode.WEBHOOK_UNSUPPORTED_REQUEST, 400, {
          contentType:
            'Klang webhooks take application/json. In GitHub, edit the webhook and set its Content type to application/json.',
        }),
      );
    });

    /** Publishing: Discord's `POST /webhooks/{id}/{token}`. 204, or the message with `?wait=true`. */
    instance.post(`${base}/:webhookId/:token`, async (request, reply) => {
      const params = tokenParams.parse(request.params);
      if (isInteractionToken(params.token)) {
        const wait = webhookExecuteQuerySchema.safeParse(request.query);
        return executeFollowUp(request, reply, params, wait.success && wait.data.wait);
      }
      const row = await webhookFromUrl(request, reply, params);
      if (row === null) return reply;

      const query = webhookExecuteQuerySchema.parse(request.query);
      const received = await receiveBody(request, webhookUpload(row, reply));
      const raw = received.body ?? {};
      const body = webhookExecuteSchema.parse(raw);
      if (body.thread_name != null)
        unsupported({ thread_name: 'A webhook can’t open a thread yet.' });
      const newAttachments = namedUploads(
        received.uploads,
        received.files,
        attachmentRequestsOf(raw),
      );

      const content = body.content ?? '';
      // `attachment://` images point at its files (resolved when it's written).
      const richEmbeds = cleanRichEmbeds(body.embeds ?? [], { attachments: true });
      if (content.trim() === '' && richEmbeds.length === 0 && newAttachments === undefined) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          content: 'A message needs content, an embed or a file.',
        });
      }
      const destination = await destinationOf(row, query.thread_id);
      assertWritable(destination);
      const author = authorFor(row, body);
      const access = webhookAccess(row, destination);
      await enforceAutomod({
        automod: automodFor(access),
        access,
        authorId: null,
        webhook: author,
        content: messageTextForAutomod({ content, richEmbeds }),
        log: request.log,
      });
      const mentions = await resolveWebhookMentions({
        guildId: row.guildId,
        content,
        canMentionEveryone: row.canMentionEveryone,
        allowed: body.allowed_mentions,
      });

      // In a thread, the one message path does the rest, as for a person: its count and its
      // last activity, its followers' unreads, a revival after 7 days and who gets to follow it
      // (the people it mentions by name; never the webhook, which isn't an account).
      const message = await sendMessage({
        authorId: null,
        webhook: author,
        mentions,
        guildId: row.guildId,
        channelId: destination.channel.id,
        thread: destination.thread,
        permissions: 0n,
        guildType: 'server',
        account: { limits: [] },
        content,
        richEmbeds,
        newAttachments,
        flags: body.flags ?? 0,
        log: request.log,
      });
      if (!query.wait) return reply.status(204).send();
      return reply.status(200).send(toDiscordMessage(message));
    });

    /** The webhook, without its token (Discord's `GET /webhooks/{id}/{token}`). */
    instance.get(`${base}/:webhookId/:token`, async (request, reply) => {
      const params = tokenParams.parse(request.params);
      if (isInteractionToken(params.token)) return getApplicationWebhook(request, reply, params);
      const row = await webhookFromUrl(request, reply, params);
      if (row === null) return reply;
      return {
        type: 1,
        id: outId(row.id.toString()),
        name: row.name,
        avatar: null,
        avatar_url: webhookAvatarUrl(row),
        channel_id: outId(row.channelId.toString()),
        guild_id: outId(row.guildId.toString()),
        application_id: null,
      };
    });

    /**
     * Editing the webhook with its own token (Discord's `PATCH /webhooks/{id}/{token}`, 0.0.28):
     * its name and its avatar (image data, checked by its bytes), as discord.js's `webhook.edit()`
     * sends them. Whoever has the URL could already publish with it; as in Discord, they can also
     * rename it or delete it. Its own bucket (`webhook-manage`, per webhook), the audit row without
     * an actor and `WEBHOOKS_UPDATE`. An interaction's token can't: Discord's 404.
     */
    instance.patch(
      `${base}/:webhookId/:token`,
      { bodyLimit: WEBHOOK_BODY_MAX_BYTES },
      async (request, reply) => {
        const params = tokenParams.parse(request.params);
        if (isInteractionToken(params.token)) {
          return reply.status(404).send({ message: '404: Not Found', code: 0 });
        }
        const row = await webhookToManage(request, reply, params);
        if (row === null) return reply;
        const body = modifyWebhookWithTokenBodySchema.parse(request.body ?? {});
        const updated = await updateWebhookWithToken(
          row,
          {
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.avatar === null ? { avatar: null } : {}),
            ...(typeof body.avatar === 'string'
              ? { avatarImage: Buffer.from(body.avatar, 'base64') }
              : {}),
          },
          { reason: auditLogReasonOf(request.headers['x-audit-log-reason']) },
        );
        return tokenWebhook(updated, params.token);
      },
    );

    /** Deleting the webhook with its own token (Discord's `DELETE /webhooks/{id}/{token}`): 204. */
    instance.delete(`${base}/:webhookId/:token`, async (request, reply) => {
      const params = tokenParams.parse(request.params);
      if (isInteractionToken(params.token)) {
        return reply.status(404).send({ message: '404: Not Found', code: 0 });
      }
      const row = await webhookToManage(request, reply, params);
      if (row === null) return reply;
      await deleteWebhookWithToken(row, {
        reason: auditLogReasonOf(request.headers['x-audit-log-reason']),
      });
      return reply.status(204).send();
    });

    /** Editing one of its messages (Discord's `PATCH …/messages/{id}`): the message back. */
    instance.patch(`${base}/:webhookId/:token/messages/:messageId`, async (request, reply) => {
      const params = tokenMessageParams.parse(request.params);
      if (isInteractionToken(params.token)) {
        return editInteractionMessage(request, reply, params);
      }
      const row = await webhookFromUrl(request, reply, params);
      if (row === null) return reply;
      const parsedId = snowflakeSchema.safeParse(params.messageId);
      // Either id (docs/12, 11.1): `?wait=true` gives the compatible one since 0.0.25.
      const internalId = parsedId.success ? fromAnyId(BigInt(parsedId.data)) : null;
      if (internalId === null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
      const messageId = { data: internalId.toString() };

      const query = webhookThreadQuerySchema.parse(request.query);
      const received = await receiveBody(request, webhookUpload(row, reply));
      const raw = received.body ?? {};
      const body = webhookEditMessageSchema.parse(raw);
      const requests = attachmentRequestsOf(raw);
      const attachments = editChanges(
        requests,
        received.files,
        namedUploads(received.uploads, received.files, requests),
      );
      const content = body.content ?? undefined;
      const richEmbeds =
        body.embeds == null ? undefined : cleanRichEmbeds(body.embeds, { attachments: true });
      const destination = await destinationOf(row, query.thread_id);
      // Editing is writing, as for a person: not in a locked thread.
      assertWritable(destination);
      const access = webhookAccess(row, destination);
      await enforceAutomod({
        automod: automodFor(access),
        access,
        authorId: null,
        webhook: webhookAuthorOf(row),
        content: messageTextForAutomod({ content: content ?? '', richEmbeds }),
        editingId: BigInt(messageId.data),
        log: request.log,
      });
      // Only where `thread_id` says, as in Discord: a thread's message isn't found without it.
      const message = await editWebhookMessage({
        messageId: BigInt(messageId.data),
        channelId: destination.channel.id,
        webhookId: row.id,
        content,
        richEmbeds,
        attachments,
        mentions: (text) =>
          resolveWebhookMentions({
            guildId: row.guildId,
            content: text,
            canMentionEveryone: row.canMentionEveryone,
            allowed: body.allowed_mentions,
          }),
      });
      if (message === null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);

      const parent = destination.thread?.parent ?? null;
      await publishToConversation(parent, row.guildId, GatewayEvent.MESSAGE_UPDATE, message);
      inBackground(request.log, 'refresh the bell excerpts', () =>
        refreshExcerpts(BigInt(message.id), row.guildId, message.content),
      );
      if (!embedsSuppressed(message.flags)) {
        scheduleLinkPreviews({
          id: BigInt(message.id),
          guildId: row.guildId,
          authorId: row.id,
          content: message.content,
          previous: message.embeds,
        });
      }
      return toDiscordMessage(message);
    });

    /**
     * Reading one of its messages (Discord's `GET …/messages/{id}`): only an interaction's
     * (`@original` and its follow-ups, 0.0.26). An incoming webhook's isn't read back (yet):
     * Discord's 404 for a route that doesn't exist, as before.
     */
    instance.get(`${base}/:webhookId/:token/messages/:messageId`, async (request, reply) => {
      const params = tokenMessageParams.parse(request.params);
      if (isInteractionToken(params.token)) return getInteractionMessage(request, reply, params);
      return reply.status(404).send({ message: '404: Not Found', code: 0 });
    });

    /** Deleting one of its messages (Discord's `DELETE …/messages/{id}`): 204. */
    instance.delete(`${base}/:webhookId/:token/messages/:messageId`, async (request, reply) => {
      const params = tokenMessageParams.parse(request.params);
      if (isInteractionToken(params.token)) return deleteInteractionMessage(request, reply, params);
      const row = await webhookFromUrl(request, reply, params);
      if (row === null) return reply;
      const parsedId = snowflakeSchema.safeParse(params.messageId);
      // Either id (docs/12, 11.1): `?wait=true` gives the compatible one since 0.0.25.
      const internalId = parsedId.success ? fromAnyId(BigInt(parsedId.data)) : null;
      if (internalId === null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
      const messageId = { data: internalId.toString() };

      const query = webhookThreadQuerySchema.parse(request.query);
      // Deleting isn't writing: also in a locked thread, as a person deletes their own.
      const destination = await destinationOf(row, query.thread_id);
      const deleted = await deleteWebhookMessage(
        BigInt(messageId.data),
        destination.channel.id,
        row.id,
      );
      if (deleted === null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
      const channelId = destination.channel.id.toString();
      const parent = destination.thread?.parent ?? null;
      await publishToConversation(parent, row.guildId, GatewayEvent.MESSAGE_DELETE, {
        id: messageId.data,
        channelId,
        guildId: row.guildId.toString(),
      });
      if (deleted.pinnedAt !== null) {
        await publishToConversation(parent, row.guildId, GatewayEvent.CHANNEL_PINS_UPDATE, {
          guildId: row.guildId.toString(),
          channelId,
          messageId: messageId.data,
          pinnedAt: null,
        });
      }
      return reply.status(204).send();
    });

    /**
     * GitHub (Discord's `/github`): the `X-GitHub-Event` header and its JSON, translated to
     * embeds (`githubEventToEmbeds`). An event Klang doesn't publish: 204 and nothing posted.
     * GitHub's signature isn't checked: the URL's token already authorizes, as in Discord.
     */
    instance.post(
      `${base}/:webhookId/:token/github`,
      { bodyLimit: GITHUB_BODY_LIMIT },
      async (request, reply) => {
        const params = tokenParams.parse(request.params);
        const row = await webhookFromUrl(request, reply, params);
        if (row === null) return reply;
        if (request.body instanceof Buffer) {
          unsupported({
            contentType: 'GitHub’s webhooks are JSON: set Content type to application/json.',
          });
        }
        const event = request.headers['x-github-event'];
        // Discord's `?thread_id=` (and `wait`, which changes nothing here: GitHub reads no body).
        const query = webhookExecuteQuerySchema.parse(request.query);
        const embeds = typeof event === 'string' ? githubEventToEmbeds(event, request.body) : null;
        if (embeds === null || embeds.length === 0) return reply.status(204).send();

        const destination = await destinationOf(row, query.thread_id);
        assertWritable(destination);
        const author = webhookAuthorOf(row);
        const access = webhookAccess(row, destination);
        await enforceAutomod({
          automod: automodFor(access),
          access,
          authorId: null,
          webhook: author,
          content: messageTextForAutomod({ content: '', richEmbeds: embeds }),
          log: request.log,
        });
        await sendMessage({
          authorId: null,
          webhook: author,
          mentions: { userIds: [], roleIds: [], everyone: false },
          guildId: row.guildId,
          channelId: destination.channel.id,
          thread: destination.thread,
          permissions: 0n,
          guildType: 'server',
          account: { limits: [] },
          content: '',
          richEmbeds: embeds,
          log: request.log,
        });
        return reply.status(204).send();
      },
    );

    done();
  });
}

/**
 * Where a webhook's URL lives: Discord's `/api/webhooks/…`, and the same under the versioned
 * bases bots use (`/api/v10/webhooks/…`, `/api/v9/webhooks/…`, 0.0.25), the same routes.
 */
const EXECUTE_BASES = ['/api/webhooks', '/api/v10/webhooks', '/api/v9/webhooks'] as const;

export function registerWebhookRoutes(app: FastifyInstance): void {
  registerManagementRoutes(app);
  for (const base of EXECUTE_BASES) registerExecuteRoutes(app, base);
}

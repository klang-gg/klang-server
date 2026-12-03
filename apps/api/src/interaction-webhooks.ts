/**
 * An application's webhook routes with an interaction's token (Klang 0.0.26, U6; docs/12, 6.4):
 * `POST /webhooks/{app}/{token}` (a follow-up), `GET` of the same (the application's webhook),
 * and `GET`/`PATCH`/`DELETE …/messages/{id|@original}`. They share their paths with the incoming
 * webhooks of 0.0.23 (routes/webhooks.ts), which hands them here when the token has an
 * interaction token's shape (96 characters; a webhook's has 64): no lookup decides it.
 *
 * As in Discord: no `Authorization` (the token is the key, for the interaction's 15 minutes),
 * outside the bot's global limit, Discord's errors and shapes, and their own bucket per
 * interaction (`bot-interaction-webhook`, 5 every 2 s, with Discord's headers). A token that
 * isn't an interaction's (or no longer is) is Discord's `10015` and spends the IP's limit.
 */
import { editMessageBodySchema, interactionMessageBodySchema } from '@klang/bot-api';
import type { Bucket } from '@klang/shared';
import { looksLikeInteractionToken, type InteractionRecord } from '@klang/shared/server-only';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { receiveBody } from './attachment-uploads.js';
import { BOT_BUCKETS, enforceGlobal, enforceRouteBucket } from './bot-rest/limits.js';
import { apiInput, BotApiResponseError, sendBotApiError } from './bot-rest/plugin.js';
import {
  answerUploadPolicy,
  attachmentRequestsOf,
  editChanges,
  namedUploads,
  withOwnAttachmentMedia,
} from './bot-rest/uploads.js';
import {
  UNKNOWN_WEBHOOK,
  answerMessageAttachments,
  applicationWebhook,
  deleteAnswerMessage,
  editAnswerMessage,
  getAnswerMessage,
  interactionByToken,
  sendFollowUp,
} from './interaction-responses.js';
import { ipSubject } from './ip.js';

/** Each interaction's requests by its token: Discord's per-webhook values. */
export const INTERACTION_WEBHOOK_BUCKET = {
  name: 'bot-interaction-webhook',
  capacity: 5,
  windowSeconds: 2,
} as const satisfies Bucket;

/** Whether a webhook route's token is an interaction's: then this module answers it. */
export function isInteractionToken(token: string): boolean {
  return looksLikeInteractionToken(token);
}

/** The interaction of the URL, within its bucket, or Discord's `10015`. */
async function interactionOf(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly webhookId: string; readonly token: string },
): Promise<InteractionRecord> {
  const record = await interactionByToken(params.webhookId, params.token);
  if (record === null) {
    await enforceGlobal(BOT_BUCKETS.globalIp, ipSubject(request));
    throw new BotApiResponseError(UNKNOWN_WEBHOOK);
  }
  await enforceRouteBucket(reply, INTERACTION_WEBHOOK_BUCKET, record.id);
  return record;
}

/** Runs a handler and answers any error the way `/api/v10` does (Discord's shape). */
async function answering(
  request: FastifyRequest,
  reply: FastifyReply,
  handler: () => Promise<unknown>,
): Promise<FastifyReply> {
  try {
    const body = await handler();
    if (body === undefined) return await reply.status(204).send();
    return await reply.status(200).send(body);
  } catch (error) {
    return sendBotApiError(error, request, reply);
  }
}

/** Reading the body of an interaction's request: JSON, or a form whose files go to storage. */
function uploadFor(record: InteractionRecord, reply: FastifyReply) {
  return { uploader: `bot:${record.applicationId}`, policy: answerUploadPolicy(record), reply };
}

/**
 * `POST /webhooks/{app}/{token}`: a follow-up, as JSON or as a form (`payload_json`, and its
 * files since 0.0.27, U7). The message with `?wait=true` (what the libraries send); without it,
 * `204`.
 */
export function executeFollowUp(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly webhookId: string; readonly token: string },
  wait: boolean,
): Promise<FastifyReply> {
  return answering(request, reply, async () => {
    const record = await interactionOf(request, reply, params);
    const received = await receiveBody(request, uploadFor(record, reply));
    // A new message: a Klang attachment URL in its components is a 400 (uploads.ts).
    const body = await withOwnAttachmentMedia(received.body ?? {}, () => []);
    const input = apiInput(interactionMessageBodySchema, body);
    const files = namedUploads(received.uploads, received.files, attachmentRequestsOf(body));
    const message = await sendFollowUp(record, input, request.log, files);
    return wait ? message : undefined;
  });
}

/** `GET /webhooks/{app}/{token}`: the application's webhook (type 3), without a token. */
export function getApplicationWebhook(
  request: FastifyRequest,
  reply: FastifyReply,
  params: { readonly webhookId: string; readonly token: string },
): Promise<FastifyReply> {
  return answering(request, reply, async () =>
    applicationWebhook(await interactionOf(request, reply, params)),
  );
}

interface MessageParams {
  readonly webhookId: string;
  readonly token: string;
  readonly messageId: string;
}

/** `GET …/messages/{id|@original}`. */
export function getInteractionMessage(
  request: FastifyRequest,
  reply: FastifyReply,
  params: MessageParams,
): Promise<FastifyReply> {
  return answering(request, reply, async () =>
    getAnswerMessage(await interactionOf(request, reply, params), params.messageId),
  );
}

/**
 * `PATCH …/messages/{id|@original}`: the message back. Its files as in a bot's edit (0.0.27,
 * U7): `attachments` lists the ones that stay, and a form's files are added.
 */
export function editInteractionMessage(
  request: FastifyRequest,
  reply: FastifyReply,
  params: MessageParams,
): Promise<FastifyReply> {
  return answering(request, reply, async () => {
    const record = await interactionOf(request, reply, params);
    const received = await receiveBody(request, uploadFor(record, reply));
    const requests = attachmentRequestsOf(received.body);
    const changes = editChanges(
      requests,
      received.files,
      namedUploads(received.uploads, received.files, requests),
    );
    // Its own attachment URLs in the components: only the files it keeps (uploads.ts).
    const body = await withOwnAttachmentMedia(received.body ?? {}, async () => {
      const files = await answerMessageAttachments(record, params.messageId);
      const keep = changes.keep;
      return keep === null ? files : files.filter((file) => keep.includes(BigInt(file.id)));
    });
    const edit = apiInput(editMessageBodySchema, body);
    return editAnswerMessage(record, params.messageId, edit, request.log, changes);
  });
}

/** `DELETE …/messages/{id|@original}`: `204`. */
export function deleteInteractionMessage(
  request: FastifyRequest,
  reply: FastifyReply,
  params: MessageParams,
): Promise<FastifyReply> {
  return answering(request, reply, async () => {
    const record = await interactionOf(request, reply, params);
    await deleteAnswerMessage(record, params.messageId, request.log);
    return undefined;
  });
}

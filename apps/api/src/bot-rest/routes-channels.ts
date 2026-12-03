/**
 * `/api/v10`: a channel, its messages (read, send, edit, delete), "is typing" and the bot's own
 * reactions (docs/07, the 0.0.25 plan, point 3). Every action goes through the message services
 * (services/messages.ts) with the bot as the actor: the same access, permissions, AutoMod,
 * slowmode and buckets as a person's, minus the verification level (docs/12, 11.4).
 */
import {
  apiIdSchema,
  apiError,
  ApiJsonError,
  createMessageBodySchema,
  editMessageBodySchema,
  EMPTY_MESSAGE_RESPONSE,
  invalidFormBody,
  isEmptyMessage,
  isVisibleToBots,
  listMessagesQuerySchema,
  parseReactionParam,
  toApiChannel,
  toApiPrivateChannel,
  toApiThread,
} from '@klang/bot-api';
import { ErrorCode, isComponentsV2, Permission, type Message } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { receiveBody } from '../attachment-uploads.js';
import { memberIdsOf } from '../conversations.js';
import { ApiError } from '../errors.js';
import { requireChannelAccess, requireConversationAccess } from '../permissions.js';
import { storedReactionKey } from '../reaction-users.js';
import {
  addOwnReactionAs,
  conversationPermissionAs,
  deleteMessageAs,
  editMessageAs,
  getMessageAs,
  listMessagesAs,
  removeOwnReactionAs,
  sendMessageAs,
  suppressEmbedsAs,
  triggerTypingAs,
} from '../services/messages.js';
import { valkey } from '../valkey.js';

import { botActor, botContext, botOf, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { editedMessage, isFlagsOnlyEdit, suppressesEmbeds } from './message-edits.js';
import { toBotMessage, toBotMessages, type MessageReader } from './messages.js';
import { apiInput, BotApiResponseError } from './plugin.js';
import {
  channelSource,
  everyoneRoleIdOf,
  messageExists,
  overwritesOf,
  publicUsersById,
  threadOf,
} from './reads.js';
import {
  attachmentRequestsOf,
  botUploadPolicy,
  editChanges,
  hasFiles,
  namedUploads,
  withOwnAttachmentMedia,
} from './uploads.js';

const channelParams = z.object({ channelId: apiIdSchema });
const messageParams = channelParams.extend({ messageId: apiIdSchema });
const reactionParams = messageParams.extend({ emoji: z.string().min(1).max(200) });

/** How long `enforce_nonce` remembers a nonce (Discord: "a few minutes"). */
const NONCE_SECONDS = 5 * 60;
const NONCE_PENDING = 'pending';

/** Who reads, for the conversion: the bot, its flags, and whether the channel is a DM. */
export async function readerOf(request: FastifyRequest, channelId: bigint): Promise<MessageReader> {
  const { principal } = botOf(request);
  // From the access cache: the service has just resolved the same access.
  const access = await requireConversationAccess(channelId, principal.applicationId);
  return {
    botId: principal.applicationId,
    flags: principal.flags,
    channelId,
    private: access.guildType !== 'server',
  };
}

/** The emoji of a reaction route as Klang stores it, or Discord's `10014`. */
function reactionEmoji(raw: string): string {
  const parsed = parseReactionParam(raw);
  if (parsed === null) {
    throw new BotApiResponseError(apiError(400, ApiJsonError.UNKNOWN_EMOJI, 'Unknown Emoji'));
  }
  return parsed.kind === 'unicode' ? parsed.emoji : `${parsed.name}:${parsed.id}`;
}

function nonceKey(botId: bigint, nonce: string): string {
  return `bot-nonce:${botId.toString()}:${nonce}`;
}

export function registerChannelRoutes(app: FastifyInstance): void {
  /**
   * A channel the bot sees: a server's (with its overwrites flattened), a thread, or its DM.
   * One it can't see doesn't exist (`10003`, as in `/api/v1`).
   */
  app.get('/channels/:channelId', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.message);
    const botId = botOf(request).principal.applicationId;
    const access = await requireChannelAccess(BigInt(channelId), botId);
    const { channel } = access;
    if (access.guildType !== 'server') {
      const others = (await memberIdsOf(access.guildId)).filter((id) => id !== botId);
      const users = await publicUsersById(others);
      return toApiPrivateChannel({
        channelId,
        type: access.guildType,
        name: access.guildType === 'group' ? channel.name : null,
        iconUrl: null,
        ownerId: null,
        recipients: others.flatMap((id) => users.get(id.toString()) ?? []),
        lastMessageId: channel.lastMessageId?.toString() ?? null,
      });
    }
    if (channel.type === 'thread') {
      return toApiThread(threadOf(channel), { rateLimitPerUser: access.parent?.rateLimitPerUser });
    }
    const [overwrites, everyoneRoleId] = await Promise.all([
      overwritesOf(channel.parentId === null ? [channel.id] : [channel.id, channel.parentId]),
      everyoneRoleIdOf(access.guildId),
    ]);
    return toApiChannel(
      { guildId: access.guildId.toString(), everyoneRoleId },
      channelSource(channel, overwrites),
    );
  });

  /** A page of messages: `around`, `before` or `after`, and up to 100 (50 by default). */
  app.get('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const query = apiInput(listMessagesQuerySchema, request.query);
    await spendRead(request, reply, READ_BUCKETS.messages);
    const id = BigInt(channelId);
    const messages = await listMessagesAs(botActor(request), id, {
      before: query.before === undefined ? undefined : BigInt(query.before),
      after: query.after === undefined ? undefined : BigInt(query.after),
      around: query.around === undefined ? undefined : BigInt(query.around),
      limit: query.limit,
      // Full pages: a page cut short by tombstones would end a library's paging early.
      withoutTombstones: true,
    });
    return toBotMessages(await readerOf(request, id), messages);
  });

  app.get('/channels/:channelId/messages/:messageId', async (request, reply) => {
    const { channelId, messageId } = apiInput(messageParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.message);
    const id = BigInt(channelId);
    const message = await getMessageAs(botActor(request), id, BigInt(messageId));
    if (!isVisibleToBots(message)) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
    return toBotMessage(await readerOf(request, id), message);
  });

  /**
   * Sending, in JSON or as a form with files (0.0.27, U7: `payload_json` and `files[n]`, streamed
   * to storage with the server's plan limits, uploads.ts): the person's path (`sendMessageAs`). A
   * reply only in the same channel; with `fail_if_not_exists: false`, a reply to a message that
   * isn't there goes as a plain message. With `enforce_nonce`, the same nonce within 5 minutes
   * gives back the message already sent.
   */
  app.post('/channels/:channelId/messages', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    const id = BigInt(channelId);
    const actor = botActor(request);
    const upload = {
      uploader: `bot:${actor.userId.toString()}`,
      policy: botUploadPolicy(actor, id),
      reply,
    };
    const received = await receiveBody(request, upload);
    // A new message has no files of its own yet: a Klang attachment URL in a component is a 400.
    const body = await withOwnAttachmentMedia(received.body, () => []);
    const input = apiInput(createMessageBodySchema, body);
    const newAttachments = namedUploads(
      received.uploads,
      received.files,
      attachmentRequestsOf(body),
    );
    if (isEmptyMessage(input) && !hasFiles(newAttachments)) {
      throw new BotApiResponseError(EMPTY_MESSAGE_RESPONSE);
    }

    let replyToId: bigint | undefined;
    if (input.reply !== null) {
      if (input.reply.channelId !== null && input.reply.channelId !== channelId) {
        throw new BotApiResponseError(
          invalidFormBody([
            {
              path: ['message_reference', 'channel_id'],
              code: 'custom',
              message: 'Klang replies only to messages of the same channel.',
            },
          ]),
        );
      }
      const target = BigInt(input.reply.messageId);
      if (input.reply.failIfNotExists || (await messageExists(id, target))) replyToId = target;
    }

    const key =
      input.enforceNonce && input.nonce !== null ? nonceKey(actor.userId, input.nonce) : null;
    if (key !== null) {
      const claimed = await valkey.set(key, NONCE_PENDING, 'EX', NONCE_SECONDS, 'NX');
      if (claimed === null) {
        const earlier = await valkey.get(key);
        const [earlierChannel, earlierMessage] = (earlier ?? '').split(':');
        if (earlierChannel === undefined || earlierMessage === undefined) {
          throw new BotApiResponseError(
            apiError(400, ApiJsonError.GENERAL, 'A message with this nonce is being sent.'),
          );
        }
        const message = await getMessageAs(actor, BigInt(earlierChannel), BigInt(earlierMessage));
        // The message already exists: these files go nowhere.
        await received.discard();
        return toBotMessage(await readerOf(request, BigInt(earlierChannel)), message);
      }
    }

    let message: Message;
    try {
      message = await sendMessageAs(
        actor,
        id,
        {
          content: input.content,
          replyToId,
          nonce: input.nonce ?? undefined,
          stickerId: input.stickerId === null ? undefined : BigInt(input.stickerId),
          poll: input.poll ?? undefined,
          richEmbeds: input.embeds,
          flags: input.flags,
          components: input.components,
          allowedMentions: input.allowedMentions,
          newAttachments,
        },
        botContext(request, reply),
      );
    } catch (error) {
      if (key !== null) await valkey.del(key);
      throw error;
    }
    if (key !== null) {
      await valkey.set(key, `${channelId}:${message.id}`, 'EX', NONCE_SECONDS);
    }
    return toBotMessage(await readerOf(request, id), message);
  });

  /**
   * Editing its own message: the text, the embeds, the components and (U7) the files, as JSON or
   * as a form (what isn't sent stays). Someone else's is Discord's `50005`, unless the edit is
   * only `flags`: with `MANAGE_MESSAGES`, it turns `SUPPRESS_EMBEDS` on. The message is read
   * first: its flag decides whether the components are v1 or v2 (an edit without `flags`), and
   * `attachment://` names its files that stay and the new ones (`editedMessage`); `attachments`
   * lists the files that stay (Discord's rule).
   */
  app.patch('/channels/:channelId/messages/:messageId', async (request, reply) => {
    const { channelId, messageId } = apiInput(messageParams, request.params);
    const id = BigInt(channelId);
    const target = BigInt(messageId);
    const actor = botActor(request);
    const upload = {
      uploader: `bot:${actor.userId.toString()}`,
      policy: botUploadPolicy(actor, id),
      reply,
    };
    const received = await receiveBody(request, upload);
    const requests = attachmentRequestsOf(received.body);
    const changes = editChanges(
      requests,
      received.files,
      namedUploads(received.uploads, received.files, requests),
    );

    const current = await getMessageAs(actor, id, target);
    const own = current.author?.id === actor.userId.toString();
    // Only `flags`: of them, `SUPPRESS_EMBEDS` (as a person's "Remove previews"), on its own
    // message or, with `MANAGE_MESSAGES`, on someone else's, as in Discord. Turning
    // `IS_COMPONENTS_V2` on is an edit of its own (below).
    if (isFlagsOnlyEdit(received.body, received.files.length)) {
      const flags = apiInput(editMessageBodySchema, received.body);
      if (!own || isComponentsV2(flags.flags ?? 0) === isComponentsV2(current.flags)) {
        let message = current;
        if (suppressesEmbeds(current, flags)) {
          message = await suppressEmbedsAs(actor, id, target, botContext(request, reply));
        } else if (!own) {
          // Nothing to change (already suppressed, or the bit off: the previews never come back).
          await conversationPermissionAs(actor, id, Permission.MANAGE_MESSAGES);
        }
        return toBotMessage(await readerOf(request, id), message);
      }
    }
    if (!own) {
      throw new BotApiResponseError(
        apiError(
          403,
          ApiJsonError.CANNOT_EDIT_OTHERS_MESSAGE,
          'Cannot edit a message authored by another user',
        ),
      );
    }
    // Its own attachment URLs in the components: only the files it keeps (uploads.ts).
    const keep = changes.keep;
    const body = await withOwnAttachmentMedia(received.body, () =>
      keep === null
        ? current.attachments
        : current.attachments.filter((file) => keep.includes(BigInt(file.id))),
    );
    const input = apiInput(editMessageBodySchema, body);
    const message = await editMessageAs(
      actor,
      id,
      target,
      editedMessage(current, input, changes),
      botContext(request, reply),
    );
    return toBotMessage(await readerOf(request, id), message);
  });

  /** Deleting: its own, or anyone's with `MANAGE_MESSAGES`. */
  app.delete('/channels/:channelId/messages/:messageId', async (request, reply) => {
    const { channelId, messageId } = apiInput(messageParams, request.params);
    await deleteMessageAs(
      botActor(request),
      BigInt(channelId),
      BigInt(messageId),
      botContext(request, reply),
    );
    return reply.status(204).send();
  });

  app.post('/channels/:channelId/typing', async (request, reply) => {
    const { channelId } = apiInput(channelParams, request.params);
    await triggerTypingAs(botActor(request), BigInt(channelId), botContext(request, reply));
    return reply.status(204).send();
  });

  /** Its own reaction: a Unicode emoji, or a custom one as `name:id` (either id). */
  app.put(
    '/channels/:channelId/messages/:messageId/reactions/:emoji/@me',
    async (request, reply) => {
      const params = apiInput(reactionParams, request.params);
      await addOwnReactionAs(
        botActor(request),
        BigInt(params.channelId),
        BigInt(params.messageId),
        reactionEmoji(params.emoji),
        botContext(request, reply),
      );
      return reply.status(204).send();
    },
  );

  app.delete(
    '/channels/:channelId/messages/:messageId/reactions/:emoji/@me',
    async (request, reply) => {
      const params = apiInput(reactionParams, request.params);
      const messageId = BigInt(params.messageId);
      const emoji = reactionEmoji(params.emoji);
      // A custom emoji is stored with the name it was first used with (emojis.ts).
      const stored = (await storedReactionKey(messageId, emoji)) ?? emoji;
      await removeOwnReactionAs(botActor(request), BigInt(params.channelId), messageId, stored);
      return reply.status(204).send();
    },
  );
}

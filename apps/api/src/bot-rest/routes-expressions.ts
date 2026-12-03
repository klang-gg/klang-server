/**
 * `/api/v10`: a server's emojis and stickers (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6").
 * Every change goes through the expression services (services/expressions.ts) with the bot as
 * the actor: `MANAGE_GUILD_EXPRESSIONS` (Discord's bit 30), the per-server bucket, the caps of the
 * server's tier (`30008` / `30039`), the file checks, the audit rows (with `X-Audit-Log-Reason`)
 * and `GUILD_EMOJIS_UPDATE` / `GUILD_STICKERS_UPDATE`, which the bot gateway sends on.
 *
 * Reading needs no permission, as in Discord (every member gets them in its `GUILD_CREATE`); who
 * uploaded each one only goes to a bot that manages them. Creating a sticker (0.0.28, U6) is
 * Discord's form (`multipart/form-data`): the permission, the bucket and the cap go first, and only
 * then is the form read, whole and in memory (512 KB at most).
 */
import {
  apiIdSchema,
  createEmojiBodySchema,
  createStickerFormSchema,
  modifyEmojiBodySchema,
  modifyStickerBodySchema,
  toApiGuildEmoji,
  toApiGuildSticker,
  auditLogReasonOf,
} from '@klang/bot-api';
import { EMOJI_MAX_BYTES, ErrorCode, Permission, STICKER_MAX_BYTES, has } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { receiveSmallForm } from '../attachment-uploads.js';
import { assertServerGuild, emojisWithAuthor } from '../emojis.js';
import { ApiError } from '../errors.js';
import { requireGuildMembership } from '../permissions.js';
import {
  createEmojiFromImageAs,
  createStickerFromImageAs,
  deleteEmojiAs,
  deleteStickerAs,
  editStickerAs,
  renameEmojiAs,
} from '../services/expressions.js';
import { stickersWithAuthor } from '../stickers.js';

import { botActor, botContext, botOf, spendRead } from './context.js';
import { READ_BUCKETS } from './limits.js';
import { apiInput } from './plugin.js';

const guildParams = z.object({ id: apiIdSchema });
const emojiParams = guildParams.extend({ emojiId: apiIdSchema });
const stickerParams = guildParams.extend({ stickerId: apiIdSchema });
const createEmojiBody = createEmojiBodySchema(EMOJI_MAX_BYTES);

function reasonOf(request: FastifyRequest): string | null {
  return auditLogReasonOf(request.headers['x-audit-log-reason']);
}

/**
 * The bot reading a server's expressions: it's in it (`10004` otherwise) and it's a server.
 * Whether it manages them decides if the uploader goes along.
 */
async function reader(request: FastifyRequest, guildId: bigint): Promise<boolean> {
  const access = await requireGuildMembership(guildId, botOf(request).principal.applicationId);
  await assertServerGuild(guildId);
  return has(access.permissions, Permission.MANAGE_GUILD_EXPRESSIONS);
}

export function registerExpressionRoutes(app: FastifyInstance): void {
  // --- Emojis ---

  app.get('/guilds/:id/emojis', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const withUser = await reader(request, guildId);
    return (await emojisWithAuthor(guildId)).map((emoji) => toApiGuildEmoji(emoji, withUser));
  });

  app.get('/guilds/:id/emojis/:emojiId', async (request, reply) => {
    const { id, emojiId } = apiInput(emojiParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const withUser = await reader(request, guildId);
    const emoji = (await emojisWithAuthor(guildId)).find((candidate) => candidate.id === emojiId);
    if (emoji === undefined) throw new ApiError(ErrorCode.UNKNOWN_EMOJI, 404);
    return toApiGuildEmoji(emoji, withUser);
  });

  /** Creating one with its image as a data URI (256 KB), as Discord takes it. */
  app.post('/guilds/:id/emojis', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const body = apiInput(createEmojiBody, request.body);
    const emoji = await createEmojiFromImageAs(
      botActor(request),
      BigInt(id),
      { name: body.name, image: Buffer.from(body.image, 'base64') },
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return reply.status(201).send(toApiGuildEmoji(emoji, true));
  });

  /**
   * Renaming it (what an emoji has to change). Without a name it keeps its own: the same
   * permission, and nothing written.
   */
  app.patch('/guilds/:id/emojis/:emojiId', async (request, reply) => {
    const { id, emojiId } = apiInput(emojiParams, request.params);
    const body = apiInput(modifyEmojiBodySchema, request.body ?? {});
    const guildId = BigInt(id);
    let name = body.name;
    if (name === undefined) {
      await reader(request, guildId);
      const current = (await emojisWithAuthor(guildId)).find((emoji) => emoji.id === emojiId);
      if (current === undefined) throw new ApiError(ErrorCode.UNKNOWN_EMOJI, 404);
      name = current.name;
    }
    const emoji = await renameEmojiAs(
      botActor(request),
      guildId,
      BigInt(emojiId),
      name,
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return toApiGuildEmoji(emoji, true);
  });

  app.delete('/guilds/:id/emojis/:emojiId', async (request, reply) => {
    const { id, emojiId } = apiInput(emojiParams, request.params);
    await deleteEmojiAs(
      botActor(request),
      BigInt(id),
      BigInt(emojiId),
      botContext(request, reply),
      {
        reason: reasonOf(request),
      },
    );
    return reply.status(204).send();
  });

  // --- Stickers ---

  app.get('/guilds/:id/stickers', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const withUser = await reader(request, guildId);
    return (await stickersWithAuthor(guildId)).map((sticker) =>
      toApiGuildSticker(sticker, withUser),
    );
  });

  app.get('/guilds/:id/stickers/:stickerId', async (request, reply) => {
    const { id, stickerId } = apiInput(stickerParams, request.params);
    await spendRead(request, reply, READ_BUCKETS.guild);
    const guildId = BigInt(id);
    const withUser = await reader(request, guildId);
    const sticker = (await stickersWithAuthor(guildId)).find(
      (candidate) => candidate.id === stickerId,
    );
    if (sticker === undefined) throw new ApiError(ErrorCode.UNKNOWN_STICKER, 404);
    return toApiGuildSticker(sticker, withUser);
  });

  /**
   * Creating one from Discord's form: `name`, `description`, `tags` (its emoji in Klang) and the
   * `file`. PNG, WebP or GIF (by the bytes), 512 KB and 320 × 320 at most, the tier's cap
   * (`30039`), as the app's.
   */
  app.post('/guilds/:id/stickers', async (request, reply) => {
    const { id } = apiInput(guildParams, request.params);
    const actor = botActor(request);
    const sticker = await createStickerFromImageAs(
      actor,
      BigInt(id),
      async () => {
        const form = await receiveSmallForm(request, {
          uploader: `bot:${actor.userId.toString()}`,
          reply,
          maxFileBytes: STICKER_MAX_BYTES,
          // Discord's `40005` (413), as a message's file over the plan's limit.
          tooLarge: () => {
            throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 413, {
              file: `a sticker can’t be larger than ${String(STICKER_MAX_BYTES / 1024)} KB.`,
            });
          },
        });
        const fields = apiInput(createStickerFormSchema, Object.fromEntries(form.fields));
        if (form.file === null) {
          throw new ApiError(ErrorCode.INVALID_BODY, 400, [
            { path: 'file', message: 'The sticker’s file is required.' },
          ]);
        }
        return { ...fields, image: form.file.bytes };
      },
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return reply.status(201).send(toApiGuildSticker(sticker, true));
  });

  /** Its name, its description and its `tags` (one emoji, in Klang). */
  app.patch('/guilds/:id/stickers/:stickerId', async (request, reply) => {
    const { id, stickerId } = apiInput(stickerParams, request.params);
    const change = apiInput(modifyStickerBodySchema, request.body ?? {});
    const sticker = await editStickerAs(
      botActor(request),
      BigInt(id),
      BigInt(stickerId),
      change,
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return toApiGuildSticker(sticker, true);
  });

  app.delete('/guilds/:id/stickers/:stickerId', async (request, reply) => {
    const { id, stickerId } = apiInput(stickerParams, request.params);
    await deleteStickerAs(
      botActor(request),
      BigInt(id),
      BigInt(stickerId),
      botContext(request, reply),
      { reason: reasonOf(request) },
    );
    return reply.status(204).send();
  });
}

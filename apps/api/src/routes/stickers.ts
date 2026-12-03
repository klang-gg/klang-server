/**
 * A server's sticker routes (docs/02, server stickers; docs/09), copied from the
 * emoji ones.
 *
 * They all require `MANAGE_GUILD_EXPRESSIONS` (docs/04) and that the guild is a server.
 * Members need none to send them: they get them in the `READY`, in each `GUILD_CREATE` and
 * in `GUILD_STICKERS_UPDATE` (docs/03). Each change goes in the server's audit log (its
 * `changes` keys, `nombre`, `emoji`, `descripcion`, `antes` and `despues`, are stored: see
 * the notes). The actions live in services/expressions.ts, shared with `/api/v10` (0.0.27).
 */
import {
  Permission,
  createStickerSchema,
  createStickerUploadSchema,
  updateStickerSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assertServerGuild } from '../emojis.js';
import { requireGuildPermission } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requestContext, userActor } from '../services/actor.js';
import {
  createStickerAs,
  deleteStickerAs,
  editStickerAs,
  listStickersAs,
} from '../services/expressions.js';
import { requireSession } from '../session.js';
import { createStickerUpload } from '../stickers.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const stickerParams = guildParams.extend({ stickerId: snowflakeSchema });

export function registerStickerRoutes(app: FastifyInstance): void {
  /** The stickers with their description and who uploaded them, for Server Settings › Stickers. */
  app.get('/api/v1/guilds/:guildId/stickers', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    return listStickersAs(userActor(session), BigInt(guildId));
  });

  /**
   * The URL to upload a new one's image, with the type and the size signed (512 KB at most).
   * If the server already has as many as its tier allows, it isn't even asked for.
   */
  app.post('/api/v1/guilds/:guildId/stickers/upload', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { format, size } = createStickerUploadSchema.parse(request.body);
    await requireGuildPermission(
      BigInt(guildId),
      session.userId,
      Permission.MANAGE_GUILD_EXPRESSIONS,
    );
    await assertServerGuild(BigInt(guildId));
    await enforce(BUCKETS.upload, session.userId.toString(), reply);
    return createStickerUpload(BigInt(guildId), format, size);
  });

  /** Creates the sticker with what was uploaded: checks the real file and tells everyone. */
  app.post('/api/v1/guilds/:guildId/stickers', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { name, emoji, description, key } = createStickerSchema.parse(request.body);
    const sticker = await createStickerAs(
      userActor(session),
      BigInt(guildId),
      { name, emoji, description: description ?? null, key },
      requestContext(request, reply),
    );
    return reply.status(201).send(sticker);
  });

  app.patch('/api/v1/guilds/:guildId/stickers/:stickerId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, stickerId } = stickerParams.parse(request.params);
    const change = updateStickerSchema.parse(request.body);
    return editStickerAs(
      userActor(session),
      BigInt(guildId),
      BigInt(stickerId),
      change,
      requestContext(request, reply),
    );
  });

  app.delete('/api/v1/guilds/:guildId/stickers/:stickerId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, stickerId } = stickerParams.parse(request.params);
    await deleteStickerAs(
      userActor(session),
      BigInt(guildId),
      BigInt(stickerId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });
}

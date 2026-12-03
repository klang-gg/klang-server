/**
 * A server's emoji routes (docs/02, server emojis; docs/09).
 *
 * They all require `MANAGE_GUILD_EXPRESSIONS` (docs/04) and that the guild is a server.
 * Members need none to use them: they get them in the `READY`, in each `GUILD_CREATE` and in
 * `GUILD_EMOJIS_UPDATE` (docs/03). Each change goes in the server's audit log (its
 * `changes` keys, `nombre`, `antes` and `despues`, are stored: see the notes). The actions
 * live in services/expressions.ts, shared with `/api/v10` (0.0.27).
 */
import {
  Permission,
  createEmojiSchema,
  createEmojiUploadSchema,
  updateEmojiSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assertServerGuild, createEmojiUpload } from '../emojis.js';
import { requireGuildPermission } from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requestContext, userActor } from '../services/actor.js';
import {
  createEmojiAs,
  deleteEmojiAs,
  listEmojisAs,
  renameEmojiAs,
} from '../services/expressions.js';
import { requireSession } from '../session.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const emojiParams = guildParams.extend({ emojiId: snowflakeSchema });

export function registerEmojiRoutes(app: FastifyInstance): void {
  /** The emojis with who uploaded them, for Server Settings › Emojis. */
  app.get('/api/v1/guilds/:guildId/emojis', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    return listEmojisAs(userActor(session), BigInt(guildId));
  });

  /**
   * The URL to upload a new one's image, with the type and the size signed (256 KB at most).
   * If the server already has as many as its tier allows, it isn't even asked for.
   */
  app.post('/api/v1/guilds/:guildId/emojis/upload', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { format, size } = createEmojiUploadSchema.parse(request.body);
    await requireGuildPermission(
      BigInt(guildId),
      session.userId,
      Permission.MANAGE_GUILD_EXPRESSIONS,
    );
    await assertServerGuild(BigInt(guildId));
    await enforce(BUCKETS.upload, session.userId.toString(), reply);
    return createEmojiUpload(BigInt(guildId), format, size);
  });

  /** Creates the emoji with what was uploaded: checks the real file and tells everyone. */
  app.post('/api/v1/guilds/:guildId/emojis', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { name, key } = createEmojiSchema.parse(request.body);
    const emoji = await createEmojiAs(
      userActor(session),
      BigInt(guildId),
      { name, key },
      requestContext(request, reply),
    );
    return reply.status(201).send(emoji);
  });

  app.patch('/api/v1/guilds/:guildId/emojis/:emojiId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, emojiId } = emojiParams.parse(request.params);
    const { name } = updateEmojiSchema.parse(request.body);
    return renameEmojiAs(
      userActor(session),
      BigInt(guildId),
      BigInt(emojiId),
      name,
      requestContext(request, reply),
    );
  });

  app.delete('/api/v1/guilds/:guildId/emojis/:emojiId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, emojiId } = emojiParams.parse(request.params);
    await deleteEmojiAs(
      userActor(session),
      BigInt(guildId),
      BigInt(emojiId),
      requestContext(request, reply),
    );
    return reply.status(204).send();
  });
}

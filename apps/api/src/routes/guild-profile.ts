/**
 * Your profile in a server (Klang 0.0.28, P3): avatar, banner and bio, only yours (`@me`) and only
 * in servers. The images go the same way as the global ones (`routes/users.ts`): `POST` asks for
 * the presigned URL, `PUT` confirms what was uploaded, `DELETE` goes back to the global one. The
 * rules, in guild-profile.ts; the rows, in docs/09.
 */
import {
  confirmAvatarUploadSchema,
  createAvatarUploadSchema,
  createBannerUploadSchema,
  snowflakeSchema,
  updateGuildProfileSchema,
  type GuildMember,
} from '@klang/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import {
  confirmGuildImage,
  removeGuildImage,
  requestGuildImageUpload,
  setGuildBio,
  type GuildProfileImage,
} from '../guild-profile.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';

const guildParams = z.object({ guildId: snowflakeSchema });

/** Per person and server, like a nickname: each change reaches the whole server. */
function enforceChange(userId: bigint, guildId: string, reply: FastifyReply): Promise<void> {
  return enforce(BUCKETS.guildProfile, `${guildId}:${userId.toString()}`, reply);
}

export function registerGuildProfileRoutes(app: FastifyInstance): void {
  for (const image of ['avatar', 'banner'] as const satisfies readonly GuildProfileImage[]) {
    const route = `/api/v1/guilds/:guildId/members/@me/${image}`;
    // The sizes of the global ones: the avatar's or the banner's (signed in the URL).
    const uploadSchema = image === 'avatar' ? createAvatarUploadSchema : createBannerUploadSchema;

    /** Asks permission to upload it; the browser uploads it straight to storage. */
    app.post(route, async (request, reply) => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      await enforce(BUCKETS.upload, session.userId.toString(), reply);
      const { format, size } = uploadSchema.parse(request.body);
      return requestGuildImageUpload({
        guildId: BigInt(guildId),
        userId: session.userId,
        isAnonymous: session.isAnonymous,
        image,
        format,
        size,
      });
    });

    /** Checks what was really uploaded and, only then, sets it. Returns your member entry. */
    app.put(route, async (request, reply): Promise<GuildMember> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      const { key } = confirmAvatarUploadSchema.parse(request.body);
      await enforceChange(session.userId, guildId, reply);
      return confirmGuildImage({
        guildId: BigInt(guildId),
        userId: session.userId,
        isAnonymous: session.isAnonymous,
        image,
        key,
      });
    });

    /** Back to the global one. */
    app.delete(route, async (request, reply): Promise<GuildMember> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      await enforceChange(session.userId, guildId, reply);
      return removeGuildImage(BigInt(guildId), session.userId, image);
    });
  }

  /** Your bio in this server: `{ bio }`, and `null` or empty goes back to the global one. */
  app.patch(
    '/api/v1/guilds/:guildId/members/@me/profile',
    async (request, reply): Promise<GuildMember> => {
      const session = await requireSession(request);
      const { guildId } = guildParams.parse(request.params);
      const { bio } = updateGuildProfileSchema.parse(request.body);
      await enforceChange(session.userId, guildId, reply);
      return setGuildBio(BigInt(guildId), session.userId, bio);
    },
  );
}

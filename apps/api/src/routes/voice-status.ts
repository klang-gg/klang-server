/**
 * Setting, changing or removing a voice channel's status (docs/05, voice channel status):
 * `PUT /api/v1/channels/:channelId/voice-status` with `{ status }`.
 *
 * Only in a server's voice channels (neither DMs nor groups: there the call is the
 * conversation's, and it has no channel of its own to announce). Who can, is decided by
 * `voiceStatusDenial` (@klang/shared), the same rule the interface uses.
 */
import { eq, schema } from '@klang/db';
import {
  VOICE_STATUS_MAX_LENGTH,
  ErrorCode,
  VOICE_KEYS,
  voiceStatusLength,
  voiceStatusDenial,
  setVoiceStatusSchema,
  snowflakeSchema,
  type VoiceStatus,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { automodFor, enforceAutomod } from '../automod/check.js';
import { db } from '../db.js';
import { resolveAuthorEmojis } from '../emojis.js';
import { ApiError } from '../errors.js';
import {
  assertVerification,
  requireChannelAccess,
  missingPermissionError,
} from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { audit } from '../servers.js';
import { requireSession } from '../session.js';
import { valkey } from '../valkey.js';
import { announceVoiceStatus } from '../voice-status.js';
import { guildVoiceStates } from '../voice.js';

const params = z.object({ channelId: snowflakeSchema });

export function registerVoiceStatusRoutes(app: FastifyInstance): void {
  app.put(
    '/api/v1/channels/:channelId/voice-status',
    async (request, reply): Promise<VoiceStatus> => {
      const session = await requireSession(request);
      const { channelId } = params.parse(request.params);
      const { status } = setVoiceStatusSchema.parse(request.body);
      // Per user and channel: what the AutoMod stops also counts, so insisting with the
      // banned word doesn't fill the channel with alerts.
      await enforce(BUCKETS.voiceStatus, `${channelId}:${session.userId.toString()}`, reply);

      // Without seeing the channel, 404 (requireChannelAccess). A text one, a category or a
      // DM's call have no status: also 404, like asking for the voice token.
      const access = await requireChannelAccess(BigInt(channelId), session.userId);
      if (access.guildType !== 'server' || access.channel.type !== 'voice') {
        throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
      }

      const me = session.userId.toString();
      const inside = (await guildVoiceStates(access.guildId)).filter(
        (state) => state.channelId === channelId,
      );
      const reason = voiceStatusDenial({
        permissions: access.permissions,
        voiceState: inside.find((state) => state.userId === me) ?? null,
        occupants: inside.length,
        clear: status === null,
      });
      // A timed-out member has neither SPEAK nor MANAGE_CHANNELS: they're told with `4010` and until when.
      if (reason === 'no-permission') throw missingPermissionError(access.member);
      if (reason === 'empty-channel') throw new ApiError(ErrorCode.VOICE_CHANNEL_EMPTY, 409);
      // Setting a status is writing something everyone who sees the channel sees: it requires
      // the verification level (docs/04). Removing it doesn't.
      if (status !== null) assertVerification(access);

      let next = status;
      if (next !== null) {
        // Emojis from servers the setter isn't in stay as `:name:`, as in a message; and it's
        // measured again, since the stored name may be different.
        next = await resolveAuthorEmojis(session.userId, next);
        if (voiceStatusLength(next) > VOICE_STATUS_MAX_LENGTH) {
          throw new ApiError(ErrorCode.INVALID_BODY, 400, {
            status: `A channel status is ${String(VOICE_STATUS_MAX_LENGTH)} characters at most.`,
          });
        }
        // The server's keyword rules, as with a message: if one blocks, `4020` with the rule
        // and nothing is set. The owner and the administrators aren't checked.
        await enforceAutomod({
          automod: automodFor(access),
          access,
          authorId: session.userId,
          content: next,
          origin: 'voice_status',
          log: request.log,
        });
      }

      // The access was just read from Postgres: what was there before is what's stored. The
      // same again doesn't write, notify or go to the audit log.
      const before = access.channel.voiceStatus;
      if (before === next) return { status: next };

      // Postgres first, then the hint for the gateway and the event.
      await db
        .update(schema.channels)
        .set({ voiceStatus: next })
        .where(eq(schema.channels.id, access.channel.id));
      if (next === null) await valkey.srem(VOICE_KEYS.withStatus, channelId);
      else await valkey.sadd(VOICE_KEYS.withStatus, channelId);
      await announceVoiceStatus(access.guildId, access.channel.id, next);
      await audit({
        guildId: access.guildId,
        actorId: session.userId,
        action: 'voice_channel_status_update',
        targetId: access.channel.id,
        // Stored keys (`audit_log.changes`): see the notes.
        changes: { status: { before: before, after: next } },
      });
      return { status: next };
    },
  );
}

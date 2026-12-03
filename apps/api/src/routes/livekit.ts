/**
 * LiveKit webhooks (docs/05): the voice state's safety net.
 *
 * The state lives in our gateway, not in LiveKit; this only corrects what may have drifted:
 *
 * - `participant_joined` of someone who **isn't** recorded in that channel: they're removed.
 *   It's what prevents listening without showing up in the list with a still-valid token.
 *   If they are recorded but have something the token may not have carried (an older,
 *   still-valid token from when they weren't muted or still had the camera), the current
 *   permission is applied to them again.
 * - `participant_left` / `room_finished`: if someone whose gateway session no longer lives
 *   is still recorded (the client died without notice), their state is deleted.
 * - `track_published` of a screen or a camera declaring more resolution than its
 *   publisher's plan allows: it counts as an infraction (docs/05, enforced screen share quality and
 *   enforced camera quality; `enforced-quality.ts`).
 *
 * It goes outside `/api/v1/` (which requires a user session): LiveKit signs it with the
 * API's secret, and that's what's checked.
 */
import { schema, sql } from '@klang/db';
import { ErrorCode, presenceSessionsKey } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { WebhookReceiver } from 'livekit-server-sdk';

import { db } from '../db.js';
import { onVideoPublished, trackSource, sourcesFor } from '../enforced-quality.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { valkey } from '../valkey.js';
import {
  applyRoomPermission,
  cameraRevokedUntil,
  voiceStateIn,
  guildVoiceStates,
  removeFromRoom,
  removeFromVoice,
} from '../voice.js';

/** `voice:{guildId}:{channelId}` → its parts (docs/05), or null if it isn't ours. */
function roomChannel(room: string): { guildId: string; channelId: string } | null {
  const parts = /^voice:(\d+):(\d+)$/.exec(room);
  return parts?.[1] && parts[2] ? { guildId: parts[1], channelId: parts[2] } : null;
}

async function sessionAlive(userId: string, sessionId: string): Promise<boolean> {
  return (await valkey.sismember(presenceSessionsKey(userId), sessionId)) === 1;
}

/** Deletes the state of whoever is still recorded in the channel without a live gateway session. */
async function cleanIfOrphan(guildId: string, channelId: string, userId: string) {
  const state = await voiceStateIn(guildId, userId);
  if (state?.channelId !== channelId) return;
  if (await sessionAlive(userId, state.sessionId)) return;
  await removeFromVoice(guildId, userId);
}

/**
 * Adds to `voice_usage` how long someone was in the room: participant seconds, which is what
 * LiveKit bills. It feeds the panel's per-guild minutes (docs/06).
 */
async function recordUsage(
  guildId: string,
  joinedAt: bigint | undefined,
  leftAt: bigint | undefined,
): Promise<void> {
  if (!joinedAt || !leftAt) return;
  const seconds = Number(leftAt - joinedAt);
  // A week in a room is a broken clock, not a call.
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 7 * 24 * 3600) return;
  const day = new Date(Number(joinedAt) * 1000).toISOString().slice(0, 10);
  await db
    .insert(schema.voiceUsage)
    .values({ guildId: BigInt(guildId), day, participantSeconds: seconds })
    .onConflictDoUpdate({
      target: [schema.voiceUsage.guildId, schema.voiceUsage.day],
      set: { participantSeconds: sql`${schema.voiceUsage.participantSeconds} + ${seconds}` },
    });
}

export function registerLivekitRoutes(app: FastifyInstance): void {
  // LiveKit sends the body as `application/webhook+json`, and the signature goes over the
  // text as is: it's read without parsing.
  app.addContentTypeParser(
    'application/webhook+json',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, body);
    },
  );

  const receiver = new WebhookReceiver(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);

  app.post('/webhooks/livekit', async (request, reply) => {
    let event: Awaited<ReturnType<WebhookReceiver['receive']>>;
    try {
      event = await receiver.receive(
        typeof request.body === 'string' ? request.body : JSON.stringify(request.body),
        request.headers.authorization,
      );
    } catch {
      throw new ApiError(ErrorCode.UNAUTHENTICATED, 401);
    }

    const channel = roomChannel(event.room?.name ?? '');
    if (!channel) return reply.status(204).send();
    const { guildId, channelId } = channel;
    const userId = event.participant?.identity ?? '';

    if (event.event === 'participant_joined' && userId !== '') {
      const [state, cameraRevoked] = await Promise.all([
        voiceStateIn(guildId, userId),
        cameraRevokedUntil(userId),
      ]);
      if (state?.channelId !== channelId) {
        request.log.warn({ userId, channelId }, 'in a voice room without being recorded: out');
        await removeFromRoom({ guildId, channelId, userId });
      } else if (cameraRevoked !== null || state.mute || state.deaf) {
        // The token they join with may be older (it lasts 5 min): what counts is the current
        // state. `applyRoomPermission` checks the camera revocation again.
        await applyRoomPermission(state, await sourcesFor(guildId, channelId, userId));
      }
    } else if (event.event === 'participant_left' && userId !== '') {
      await cleanIfOrphan(guildId, channelId, userId);
      await recordUsage(guildId, event.participant?.joinedAt, event.createdAt);
    } else if (
      event.event === 'track_published' &&
      userId !== '' &&
      event.track !== undefined &&
      trackSource(event.track) !== null
    ) {
      await onVideoPublished({ guildId, channelId, userId, track: event.track });
    } else if (event.event === 'room_finished') {
      const remaining = (await guildVoiceStates(guildId)).filter((s) => s.channelId === channelId);
      for (const state of remaining) await cleanIfOrphan(guildId, channelId, state.userId);
    }

    return reply.status(204).send();
  });
}

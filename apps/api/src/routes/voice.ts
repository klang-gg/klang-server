/**
 * Voice: the token to connect to LiveKit (docs/05), DM and group calls, and voice
 * moderation.
 *
 * The API **always** issues it: LiveKit's key and secret never leave here. Minimal grants:
 * only that room, and only the sources the channel's permissions allow.
 *
 * The client asks for the token at the same time as it tells the gateway it's joining
 * (op 4). The API doesn't issue a token to anyone not registered in that channel:
 * otherwise, one could listen to a channel without showing up in the list of who's inside.
 */
import { and, eq, planOf, resolvePermissions, schema } from '@klang/db';
import {
  ErrorCode,
  GROUP_MAX_MEMBERS,
  Permission,
  isAbove,
  allowedVoiceSources,
  getEntitlements,
  has,
  qualityReportSchema,
  moderateVoiceSchema,
  screenShareDenial,
  voiceJoinDenial,
  requestVoiceTokenSchema,
  permissionsToModerate,
  canMoveTo,
  voiceRoomName,
  snowflakeSchema,
  type QualityReportResponse,
  type VoiceState,
  type VoiceToken,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { AccessToken, TrackSource } from 'livekit-server-sdk';
import { z } from 'zod';

import { isBotUser } from '../applications.js';
import { onCallJoin, isPrivateGuild, declineCall, ringAgain } from '../calls.js';
import { db } from '../db.js';
import {
  allowedQuality,
  publishedTracks,
  revokedUntil,
  assessReport,
  type DeclaredTrack,
} from '../enforced-quality.js';
import { env } from '../env.js';
import { ApiError } from '../errors.js';
import {
  requireChannelAccess,
  requireChannelPermission,
  requireGuildMembership,
  missingPermissionError,
  type ChannelAccess,
} from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { audit } from '../servers.js';
import { requireSession } from '../session.js';
import { assertNotLimited } from '../validity.js';
import { onChannelLeave } from '../voice-status.js';
import {
  applyRoomPermission,
  cameraRevokedUntil,
  withLock,
  announceLeave,
  voiceStateIn,
  guildVoiceStates,
  saveVoiceState,
  roomPermission,
  removeFromRoom,
  removeFromVoice,
  roomService,
} from '../voice.js';

const params = z.object({ channelId: snowflakeSchema });
const moderateParams = z.object({ guildId: snowflakeSchema, userId: snowflakeSchema });
const streamBody = z.object({ active: z.boolean() });
const ringBody = z.object({ userIds: z.array(snowflakeSchema).max(GROUP_MAX_MEMBERS).optional() });

/** For connecting; once inside, LiveKit keeps the session even if it expires. */
const TOKEN_TTL = '5m';

/**
 * How long to wait for the gateway to register the join. The client sends op 4 and the
 * token request at the same time, and the gateway almost always wins; this covers the
 * time it doesn't, without the client having to chain both and pay for an extra trip.
 */
const GATEWAY_WAIT_MS = 600;
const STEP_MS = 50;

/** Waits to see someone registered in that channel: their state, or null if it doesn't arrive. */
async function waitUntilInside(
  guildId: bigint,
  userId: bigint,
  channelId: string,
): Promise<VoiceState | null> {
  const deadline = Date.now() + GATEWAY_WAIT_MS;
  for (;;) {
    const state = await voiceStateIn(guildId.toString(), userId.toString());
    if (state?.channelId === channelId) return state;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
  }
}

/**
 * Whether a conversation is a DM with a bot. A bot never answers a call (bots don't talk,
 * docs/12), so nobody joins its voice, starts its call or rings in it there (docs/05): the
 * clients hide Call, and the server refuses it with `MISSING_PERMISSIONS`, as the gateway
 * refuses the op 4. A group can't have a bot (conversations.ts, `assertNoBots`). One read by
 * the primary key, only in a DM.
 */
function isBotDm(access: ChannelAccess): Promise<boolean> {
  if (access.guildType !== 'dm' || access.dmOtherUserId == null) return Promise.resolve(false);
  return isBotUser(access.dmOtherUserId);
}

export function registerVoiceRoutes(app: FastifyInstance): void {
  app.post('/api/v1/channels/:channelId/voice', async (request, reply): Promise<VoiceToken> => {
    const session = await requireSession(request);
    const { channelId } = params.parse(request.params);
    await enforce(BUCKETS.voice, session.userId.toString(), reply);
    // Calls are end-to-end encrypted (docs/05). A client from before 0.0.16 doesn't send
    // `e2ee: true`: it would neither encrypt nor decrypt, and it would join the room to
    // hear noise (and for the others to hear it in the clear). It's asked to reload.
    if (!requestVoiceTokenSchema.safeParse(request.body ?? {}).success) {
      throw new ApiError(ErrorCode.CLIENT_OUTDATED, 400);
    }

    const access = await requireChannelAccess(BigInt(channelId), session.userId);
    // Calling in a DM or a group is a `direct_messages` limit too (docs/02, limiting features).
    if (access.guildType !== 'server') assertNotLimited(session.account, 'direct_messages');
    const me = session.userId.toString();
    // If their camera was taken away for exceeding their plan's quality (docs/05, enforced camera
    // quality), the token doesn't carry it while that lasts. One Valkey read, alongside the ones
    // already made: it adds nothing to the join.
    const [states, isPrivate, cameraSuspended, withBot] = await Promise.all([
      guildVoiceStates(access.guildId),
      isPrivateGuild(access.guildId),
      cameraRevokedUntil(me),
      isBotDm(access),
    ]);
    // Calling a bot: refused before anything starts (no token, no `call_started`, no ringing).
    if (withBot) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);

    // The same rule the gateway applies, to give the reason to whoever can't join.
    const reason = voiceJoinDenial({
      type: access.channel.type,
      isPrivate,
      permissions: access.permissions,
      userLimit: access.channel.userLimit,
      occupants: states.filter((e) => e.channelId === channelId && e.userId !== me).length,
      alreadyInside: states.some((e) => e.channelId === channelId && e.userId === me),
    });
    if (reason === 'not-voice') throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
    // A timed-out user doesn't join (docs/04, timeouts): they're told with `4010` and
    // until when.
    if (reason === 'no-permission') throw missingPermissionError(access.member);
    if (reason === 'full') throw new ApiError(ErrorCode.CHANNEL_FULL, 403);

    const mine = await waitUntilInside(access.guildId, session.userId, channelId);
    if (!mine) throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);

    const room = voiceRoomName(access.guildId.toString(), channelId);
    const token = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {
      identity: me,
      ttl: TOKEN_TTL,
    });
    // The screen isn't in the token: it's granted when pressing "Share your screen", when the
    // plan's limit can be checked (see the route below). If it were in the token, a
    // modified client could share without asking and skip the limit. Whatever a moderator
    // set (muted, deafened) is also enforced from the token. Data messages, only to hand
    // out the encryption keys (`roomPermission`): chat goes through our gateway.
    token.addGrant({
      room,
      roomJoin: true,
      ...roomPermission(
        allowedVoiceSources(access.permissions, isPrivate),
        { ...mine, selfStream: false },
        { cameraRevoked: cameraSuspended !== null },
      ),
    });

    // In a DM or group, joining is calling: if there was no call, it starts and rings the
    // others. It doesn't make the token wait: the message and the ringing arrive through
    // the gateway.
    if (isPrivate) {
      void onCallJoin({
        guildId: access.guildId,
        channelId,
        userId: session.userId,
      }).catch((error: unknown) => {
        request.log.error({ err: error }, 'could not start the call');
      });
    }

    return {
      url: env.LIVEKIT_URL,
      token: await token.toJwt(),
      room,
      ...(cameraSuspended === null ? {} : { cameraSuspendedUntil: cameraSuspended }),
    };
  });

  /** Ringing again whoever hasn't joined (everyone, or the ones given). */
  app.post('/api/v1/channels/:channelId/call/ring', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = params.parse(request.params);
    const { userIds } = ringBody.parse(request.body ?? {});
    await enforce(BUCKETS.voice, session.userId.toString(), reply);

    const access = await requireChannelPermission(
      BigInt(channelId),
      session.userId,
      Permission.CONNECT,
    );
    if (access.guildType !== 'server') assertNotLimited(session.account, 'direct_messages');
    if (await isBotDm(access)) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    const call = await ringAgain({
      guildId: access.guildId,
      channelId,
      userId: session.userId,
      targets: userIds,
    });
    if (!call) throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);
    return call;
  });

  /** Declining a call: it stops ringing for the requester. */
  app.delete('/api/v1/channels/:channelId/call/ring', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = params.parse(request.params);
    const access = await requireChannelAccess(BigInt(channelId), session.userId);
    await declineCall({ guildId: access.guildId, channelId, userId: session.userId });
    return reply.status(204).send();
  });

  /**
   * Starting or stopping a screen share.
   *
   * Checks the permission and the plan's screen limit, and grants (or revokes) right away
   * the permission to publish a screen to that participant in LiveKit. Sets `selfStream`
   * in their voice state and tells the server, like the gateway.
   */
  app.post('/api/v1/channels/:channelId/voice/stream', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = params.parse(request.params);
    const { active } = streamBody.parse(request.body);
    await enforce(BUCKETS.voice, session.userId.toString(), reply);
    // Their screen was taken away for exceeding their plan's quality (docs/05, enforced screen
    // share quality): for a while they don't share again. Stopping (`active: false`) yes, always.
    if (active) {
      const until = await revokedUntil('screen', session.userId.toString());
      if (until !== null) {
        throw new ApiError(ErrorCode.SCREEN_SHARE_SUSPENDED, 403, { until });
      }
    }

    const access = await requireChannelAccess(BigInt(channelId), session.userId);
    const me = session.userId.toString();
    // The permission recomputed in the room carries the camera in a DM or a group: if it
    // was taken away (docs/05), it stays without it. Alongside the server and the plan.
    const [[guild], plan, cameraSuspended] = await Promise.all([
      db
        .select({
          tier: schema.guilds.tier,
          tierExpiresAt: schema.guilds.tierExpiresAt,
          type: schema.guilds.type,
        })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, access.guildId))
        .limit(1),
      planOf(db, session.userId),
      cameraRevokedUntil(me),
    ]);
    // How many screens fit is the server's; the quality of yours, the best between the
    // server and your plan (docs/06).
    const { maxSimultaneousStreams, maxScreenShareQuality } = getEntitlements(guild, plan);

    return withLock(`voice:lock:${channelId}`, async () => {
      const states = await guildVoiceStates(access.guildId);
      const mine = states.find((e) => e.userId === me && e.channelId === channelId);

      if (active) {
        const reason = screenShareDenial({
          permissions: access.permissions,
          inside: mine !== undefined,
          sharingInChannel: states.filter(
            (e) => e.channelId === channelId && e.selfStream && e.userId !== me,
          ).length,
          alreadySharing: mine?.selfStream ?? false,
          max: maxSimultaneousStreams,
        });
        if (reason === 'not-inside') throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);
        if (reason === 'no-permission') throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
        if (reason === 'plan-limit') {
          throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
            streams: `This channel already has ${String(maxSimultaneousStreams)} shared screens, the maximum for the server’s plan.`,
          });
        }
      }
      if (!mine) throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);

      // LiveKit first: if it can't be granted, nothing is announced.
      const isPrivate = guild !== undefined && guild.type !== 'server';
      const next: VoiceState = { ...mine, selfStream: active };
      try {
        await roomService().updateParticipant(voiceRoomName(mine.guildId, channelId), me, {
          permission: roomPermission(allowedVoiceSources(access.permissions, isPrivate), next, {
            cameraRevoked: cameraSuspended !== null,
          }),
        });
      } catch {
        // They're not in the LiveKit room (still connecting, or it dropped).
        throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);
      }

      await saveVoiceState(next);
      return { quality: maxScreenShareQuality };
    });
  });

  /**
   * What a viewer has measured of the screen share (or, since 0.0.18, of the camera) of
   * someone in their voice channel (docs/05, enforced screen share quality and enforced camera
   * quality). The client only reports when it exceeds 720p30, and it's answered with the quality
   * that user is allowed for that source: with that it stops reporting while it doesn't go above
   * it. The reporter has to be in that channel (and not deafened by a moderator, or they wouldn't
   * receive anything), and the other user, sharing in it (`6071`) or with their camera published
   * (`6072`; only in DMs and groups). Without `fuente` (a 0.0.17 client), a screen. What's done
   * with the report, in `assessReport`.
   */
  app.post(
    '/api/v1/channels/:channelId/voice/stream-reports',
    async (request, reply): Promise<QualityReportResponse> => {
      const session = await requireSession(request);
      const { channelId } = params.parse(request.params);
      const {
        userId,
        source: source,
        measurement: measured,
      } = qualityReportSchema.parse(request.body);
      await enforce(BUCKETS.viewerReport, session.userId.toString(), reply);
      const me = session.userId.toString();
      if (userId === me) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, {
          userId: 'You can’t report your own screen share.',
        });
      }

      const access = await requireChannelAccess(BigInt(channelId), session.userId);
      const inChannel = (await guildVoiceStates(access.guildId)).filter(
        (e) => e.channelId === channelId,
      );
      const mine = inChannel.find((e) => e.userId === me);
      if (!mine) throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);
      let tracks: readonly DeclaredTrack[] | null | undefined;
      if (source === 'screen') {
        if (!inChannel.some((e) => e.userId === userId && e.selfStream)) {
          throw new ApiError(ErrorCode.SCREEN_SHARE_NOT_ACTIVE, 409);
        }
      } else {
        // The camera only exists in DMs and groups (docs/00), and isn't in the voice state:
        // whether it's published, LiveKit knows. If LiveKit doesn't answer (or hasn't seen
        // it yet), we go on: two witnesses or one clear one are needed anyway.
        if (access.guildType === 'server' || !inChannel.some((e) => e.userId === userId)) {
          throw new ApiError(ErrorCode.CAMERA_NOT_ACTIVE, 409);
        }
        tracks = await publishedTracks(access.guildId.toString(), channelId, userId);
        if (tracks !== null && !tracks.some((track) => track.source === TrackSource.CAMERA)) {
          throw new ApiError(ErrorCode.CAMERA_NOT_ACTIVE, 409);
        }
      }

      const allowed = await allowedQuality(source, access.guildId, BigInt(userId));
      if (!mine.deaf) {
        await assessReport({
          source,
          ...(tracks === undefined ? {} : { tracks }),
          guildId: access.guildId.toString(),
          channelId,
          userId,
          witness: me,
          measured,
          allowed,
          viewers: inChannel.filter((e) => e.userId !== userId).length,
        });
      }
      return { quality: allowed };
    },
  );

  /**
   * Voice moderation (docs/05): server-muting or deafening, moving to another channel or
   * disconnecting. Each with its permission **in the channel where** the user is (and
   * moving, also, in the target one), and always over someone below in the hierarchy. It's
   * enforced in LiveKit too: it doesn't depend on the client obeying.
   */
  app.patch('/api/v1/guilds/:guildId/voice-states/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, userId } = moderateParams.parse(request.params);
    const change = moderateVoiceSchema.parse(request.body);
    await enforce(BUCKETS.voice, session.userId.toString(), reply);

    // In DMs and groups there are no moderators.
    if (await isPrivateGuild(BigInt(guildId))) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    const [actor, target] = await Promise.all([
      requireGuildMembership(BigInt(guildId), session.userId),
      requireGuildMembership(BigInt(guildId), BigInt(userId)),
    ]);
    const context = {
      type: 'server' as const,
      ownerId: actor.ownerId,
      everyoneRole: actor.everyoneRole,
    };
    if (!isAbove(actor.member, target.member, context)) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    }

    return withLock(`voice:lock:moderate:${guildId}:${userId}`, async () => {
      const state = await voiceStateIn(guildId, userId);
      if (!state) throw new ApiError(ErrorCode.NOT_IN_VOICE, 409);
      for (const permission of permissionsToModerate(change)) {
        await requireChannelPermission(BigInt(state.channelId), session.userId, permission);
      }

      // Disconnect.
      if (change.channelId === null) {
        await removeFromVoice(guildId, userId);
        await audit({
          guildId: BigInt(guildId),
          actorId: session.userId,
          action: 'member_disconnect',
          targetId: BigInt(userId),
          changes: { channel: { before: state.channelId, after: null } },
        });
        return reply.status(204).send();
      }

      const silence = { mute: change.mute ?? state.mute, deaf: change.deaf ?? state.deaf };
      // Postgres first: it stays until a moderator lifts it, also when leaving
      // and coming back (docs/05, voice moderation). The gateway reads it on joining.
      if (change.mute !== undefined || change.deaf !== undefined) {
        await db
          .update(schema.guildMembers)
          .set({ isMutedByServer: silence.mute, isDeafenedByServer: silence.deaf })
          .where(
            and(
              eq(schema.guildMembers.guildId, BigInt(guildId)),
              eq(schema.guildMembers.userId, BigInt(userId)),
            ),
          );
      }

      // Move: to a voice channel of the same server the user can join.
      if (change.channelId !== undefined && change.channelId !== state.channelId) {
        const targetId = change.channelId;
        const targetChannel = await requireChannelPermission(
          BigInt(targetId),
          session.userId,
          Permission.MOVE_MEMBERS,
        );
        if (targetChannel.guildId !== BigInt(guildId) || targetChannel.channel.type !== 'voice') {
          throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
        }
        // And being able to join oneself, like in Discord: moving doesn't open rooms the
        // mover has no access to.
        if (!canMoveTo(targetChannel.permissions)) {
          throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
        }
        const theirs = await resolvePermissions(db, {
          userId: BigInt(userId),
          guildId: BigInt(guildId),
          channelId: BigInt(targetId),
        });
        const theirPermissions = theirs?.permissions ?? 0n;
        if (
          !has(theirPermissions, Permission.VIEW_CHANNEL) ||
          !has(theirPermissions, Permission.CONNECT)
        ) {
          throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
            channel: 'That person can’t join that channel.',
          });
        }
        const alreadyThere = (await guildVoiceStates(guildId)).filter(
          (e) => e.channelId === targetId,
        );
        const moved: VoiceState = {
          ...state,
          ...silence,
          channelId: targetId,
          // The screen doesn't travel: it was granted in the previous channel.
          selfStream: false,
          channelSince:
            alreadyThere
              .map((e) => e.channelSince)
              .filter(Boolean)
              .sort()[0] ?? new Date().toISOString(),
        };
        // First the leave from the old one and then the join (like the gateway). On seeing
        // itself in another channel, their client reconnects to the new room; they're
        // taken out of the old one.
        await announceLeave(state);
        await saveVoiceState(moved);
        await removeFromRoom(state);
        // If they were the last one in the previous channel, its status goes with the
        // call (docs/05).
        await onChannelLeave(guildId, state.channelId);
        await audit({
          guildId: BigInt(guildId),
          actorId: session.userId,
          action: 'member_move',
          targetId: BigInt(userId),
          changes: { channel: { before: state.channelId, after: targetId } },
        });
        return moved;
      }

      // Mute or deafen.
      // LiveKit first and then the announcement: on finding out, their client reopens the
      // microphone, and by then the permission has to be back already.
      const next: VoiceState = { ...state, ...silence };
      const theirs = await resolvePermissions(db, {
        userId: BigInt(userId),
        guildId: BigInt(guildId),
        channelId: BigInt(state.channelId),
      });
      await applyRoomPermission(next, allowedVoiceSources(theirs?.permissions ?? 0n));
      await saveVoiceState(next);
      await audit({
        guildId: BigInt(guildId),
        actorId: session.userId,
        action: 'member_voice_update',
        targetId: BigInt(userId),
        changes: {
          ...(change.mute === undefined ? {} : { mute: { before: state.mute, after: next.mute } }),
          ...(change.deaf === undefined ? {} : { deaf: { before: state.deaf, after: next.deaf } }),
        },
      });
      return next;
    });
  });
}

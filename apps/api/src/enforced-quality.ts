/**
 * Screen share and camera quality, enforced from the server (docs/05, enforced screen share
 * quality and enforced camera quality).
 *
 * The plan limits the resolution and fps of your screen and camera (docs/06), and your
 * client applies that when capturing and encoding. A modified client can skip it, and what
 * it costs (each viewer receives the whole bitrate) we pay. Calls are end-to-end encrypted:
 * the SFU doesn't see the image. What is known:
 *
 * - **What's declared.** When publishing, the client tells LiveKit the width and height of
 *   the track and its layers. It arrives in the `track_published` webhook and can be asked
 *   afterwards (`getParticipant`). Free, but the client itself writes it.
 * - **What's measured.** Whoever **watches** (not whoever streams) sees the already
 *   decrypted frames: they measure their size, the fps and the bitrate in a 20 s window and,
 *   if they go over the lowest any plan allows (720p30), they report it
 *   (`POST /channels/:id/voice/stream-reports`, with `source`: `screen` or `camera`, in Spanish on the wire until 0.0.22).
 *
 * A confirmed infraction (see `assessReport`) warns the first time
 * (`SCREEN_SHARE_QUALITY_WARNING` or `CAMERA_QUALITY_WARNING`); if it goes on after the grace
 * period, it's taken away from the server and for a while it can't be published again. The
 * screen, like when stopping sharing (the LiveKit permission, `selfStream`,
 * `SCREEN_SHARE_REVOKED`; `6070` when asking for it again). The camera goes in the token
 * (docs/05): the `camera` source is removed in the room (`CAMERA_REVOKED`), and everything
 * computing that permission respects the revocation while it lasts (`roomPermission` with
 * `cameraRevoked`, in voice.ts). The state lives in Valkey with expiry; the plan always comes
 * from Postgres.
 */
import { eq, planOf, resolvePermissions, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  isClearExcess,
  exceedsSize,
  exceedsCameraSize,
  cameraExcesses,
  screenShareExcesses,
  allowedVoiceSources,
  getEntitlements,
  voiceRoomName,
  type VideoQuality,
  type QualityExcess,
  type QualityReportSource,
  type VideoMeasurement,
} from '@klang/shared';
import { TrackSource } from 'livekit-server-sdk';

import { isPrivateGuild } from './calls.js';
import { db } from './db.js';
import { publishToUser } from './gateway.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';
import {
  applyRoomPermission,
  cameraRevokedKey,
  withLock,
  voiceStateIn,
  saveVoiceState,
  roomService,
} from './voice.js';

/** What the streamer has to lower the quality after the warning: 45 s. */
export const GRACE_AFTER_WARNING_MS = 45_000;
/**
 * How long the warning is remembered: 5 min. If they go over again within that time,
 * there's no other warning: on the next confirmed infraction (after the grace period) it's
 * taken away.
 */
export const WARNING_TTL_MS = 5 * 60_000;
/** How long one can't share again (or turn on the camera) after a revocation: 10 min. */
export const REVOCATION_MS = 10 * 60_000;
/**
 * How long a viewer's report counts to add up distinct witnesses: 90 s, a bit more than
 * four measurement windows. Each viewer reports at most once per window.
 */
export const WITNESS_WINDOW_MS = 90_000;

/** What's enforced: the screen share or the camera. */
export type EnforcedSource = QualityReportSource;

/** A source's Valkey keys (docs/01, Valkey). They all expire by themselves. */
export interface QualityKeys {
  /** When they were warned (ms), per user. */
  readonly warning: (userId: string) => string;
  /** Until when they can't publish it again (ISO), per user. */
  readonly revoked: (userId: string) => string;
  /** Who reported that stream and when (sorted set: witness → ms). */
  readonly witnesses: (guildId: string, channelId: string, userId: string) => string;
}

export const SCREEN_KEYS: QualityKeys = {
  warning: (userId) => `screen:warning:${userId}`,
  revoked: (userId) => `screen:revoked:${userId}`,
  witnesses: (guildId, channelId, userId) => `screen:witnesses:${guildId}:${channelId}:${userId}`,
};

/** The camera's; the revocation one is what everything granting the permission reads (voice.ts). */
export const CAMERA_KEYS: QualityKeys = {
  warning: (userId) => `camera:warning:${userId}`,
  revoked: cameraRevokedKey,
  witnesses: (guildId, channelId, userId) => `camera:witnesses:${guildId}:${channelId}:${userId}`,
};

export type ViolationResult = 'warned' | 'waiting' | 'revoked' | 'none';

/** Where the confirmation comes from: what's declared, two witnesses or the only one there is. */
export type ViolationOrigin = 'declared' | 'witnesses' | 'single-witness';

/** What matters of a LiveKit track (`TrackInfo`) to know what it declares. */
export interface DeclaredTrack {
  readonly source: TrackSource;
  readonly width: number;
  readonly height: number;
  readonly layers: readonly { readonly width: number; readonly height: number }[];
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/** What changes from one source to another. */
interface Rules {
  readonly keys: QualityKeys;
  /** The video track whose declared size is checked. */
  readonly track: TrackSource;
  /** The ones muted when taking it away, in case LiveKit hasn't unpublished them. */
  readonly mute: readonly TrackSource[];
  readonly excesses: (measured: VideoMeasurement, allowed: VideoQuality) => QualityExcess[];
  readonly exceedsSize: (size: Size, allowed: VideoQuality) => boolean;
  readonly events: { readonly warning: GatewayEvent; readonly revoked: GatewayEvent };
  /** For the log. */
  readonly name: string;
}

const RULES: Record<EnforcedSource, Rules> = {
  screen: {
    keys: SCREEN_KEYS,
    track: TrackSource.SCREEN_SHARE,
    mute: [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
    excesses: screenShareExcesses,
    exceedsSize,
    events: {
      warning: GatewayEvent.SCREEN_SHARE_QUALITY_WARNING,
      revoked: GatewayEvent.SCREEN_SHARE_REVOKED,
    },
    name: 'screen',
  },
  camera: {
    keys: CAMERA_KEYS,
    track: TrackSource.CAMERA,
    mute: [TrackSource.CAMERA],
    excesses: cameraExcesses,
    exceedsSize: exceedsCameraSize,
    events: {
      warning: GatewayEvent.CAMERA_QUALITY_WARNING,
      revoked: GatewayEvent.CAMERA_REVOKED,
    },
    name: 'camera',
  },
};

/** Which enforced source a LiveKit track is (the video one), or null if none. */
export function trackSource(track: Pick<DeclaredTrack, 'source'>): EnforcedSource | null {
  if (track.source === TrackSource.SCREEN_SHARE) return 'screen';
  if (track.source === TrackSource.CAMERA) return 'camera';
  return null;
}

/**
 * Whether a track's declared size (it or any of its layers) goes over what's allowed, with
 * its source's size rule (the camera accepts 4:3, `exceedsCameraSize`).
 */
export function declaredExceeds(track: DeclaredTrack, allowed: VideoQuality): boolean {
  const source = trackSource(track);
  if (source === null) return false;
  const { exceedsSize: exceeds } = RULES[source];
  return [track, ...track.layers].some(
    (size) => size.width > 0 && size.height > 0 && exceeds(size, allowed),
  );
}

/**
 * The quality someone's plan allows them in a place: the same computation as
 * `POST /voice/stream` for the screen (the best of the server's tier and their plan,
 * docs/06) and the one their client uses for the camera (`maxCameraQuality`; in a DM or a
 * group, without a tier, their plan's).
 */
export async function allowedQuality(
  source: EnforcedSource,
  guildId: bigint,
  userId: bigint,
): Promise<VideoQuality> {
  const [[guild], plan] = await Promise.all([
    db
      .select({ tier: schema.guilds.tier, tierExpiresAt: schema.guilds.tierExpiresAt })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
    planOf(db, userId),
  ]);
  const allows = getEntitlements(guild, plan);
  return source === 'screen' ? allows.maxScreenShareQuality : allows.maxCameraQuality;
}

/**
 * The tracks someone has published in LiveKit right now, or null if it isn't known (they're
 * not in the room or LiveKit doesn't answer).
 */
export async function publishedTracks(
  guildId: string,
  channelId: string,
  userId: string,
): Promise<readonly DeclaredTrack[] | null> {
  try {
    return (await roomService().getParticipant(voiceRoomName(guildId, channelId), userId)).tracks;
  } catch {
    return null;
  }
}

/**
 * Whether those tracks' declared size for a source goes over what's allowed, or null if it
 * isn't known (their tracks aren't known, or they have none of that source published).
 */
function declaredOf(
  source: EnforcedSource,
  tracks: readonly DeclaredTrack[] | null,
  allowed: VideoQuality,
): boolean | null {
  const theirs = (tracks ?? []).filter((track) => track.source === RULES[source].track);
  if (theirs.length === 0) return null;
  return theirs.some((track) => declaredExceeds(track, allowed));
}

/** What a source of someone's declares in LiveKit right now (see `declaredOf`). */
export async function declaredNow(
  source: EnforcedSource,
  guildId: string,
  channelId: string,
  userId: string,
  allowed: VideoQuality,
): Promise<boolean | null> {
  return declaredOf(source, await publishedTracks(guildId, channelId, userId), allowed);
}

/** Until when someone can't publish that source again (ISO), or null if they can. */
export async function revokedUntil(source: EnforcedSource, userId: string): Promise<string | null> {
  return valkey.get(RULES[source].keys.revoked(userId));
}

interface Violation {
  readonly source: EnforcedSource;
  readonly guildId: string;
  readonly channelId: string;
  /** The streamer. */
  readonly userId: string;
  readonly allowed: VideoQuality;
  readonly origin: ViolationOrigin;
  /** For the log: what was measured or declared, and who reported. */
  readonly details: Record<string, unknown>;
}

/**
 * A confirmed infraction. The first, a warning; if they were already warned and the grace
 * period is over, it's taken away; within the period, it waits. `SET NX` so two reports at
 * once (in two APIs) don't warn twice. The screen warning and the camera one are
 * independent.
 */
export async function recordViolation(
  infraction: Violation,
  now = Date.now(),
): Promise<ViolationResult> {
  const { source, guildId, channelId, userId, allowed } = infraction;
  const rules = RULES[source];
  const key = rules.keys.warning(userId);
  const set = await valkey.set(key, String(now), 'PX', WARNING_TTL_MS, 'NX');
  if (set !== null) {
    logger.info(
      { userId, guildId, channelId, source, origin: infraction.origin, ...infraction.details },
      `${rules.name} above the plan's quality: warning`,
    );
    await publishToUser(BigInt(userId), rules.events.warning, {
      guildId,
      channelId,
      allowed,
      graceSeconds: Math.ceil(GRACE_AFTER_WARNING_MS / 1000),
    });
    return 'warned';
  }
  const warnedAt = Number(await valkey.get(key));
  if (!Number.isFinite(warnedAt) || now - warnedAt < GRACE_AFTER_WARNING_MS) return 'waiting';
  const revoked =
    source === 'screen' ? await revokeScreen(infraction) : await revokeCamera(infraction);
  return revoked ? 'revoked' : 'none';
}

/**
 * Takes someone's screen away from the server, the same way as stopping sharing: the
 * LiveKit permission without the screen sources (LiveKit unpublishes the tracks that can no
 * longer be published; just in case, they're also muted), `selfStream` to false with its
 * `VOICE_STATE_UPDATE`, and the reason only to that user. During `REVOCATION_MS`,
 * `POST /voice/stream` answers them `6070`. If they were no longer sharing in that channel,
 * it does nothing.
 */
export async function revokeScreen(infraction: Violation): Promise<boolean> {
  const { guildId, channelId, userId } = infraction;
  return withLock(`voice:lock:${channelId}`, async () => {
    const state = await voiceStateIn(guildId, userId);
    if (state?.channelId !== channelId || !state.selfStream) return false;

    const until = new Date(Date.now() + REVOCATION_MS).toISOString();
    await valkey.set(SCREEN_KEYS.revoked(userId), until, 'PX', REVOCATION_MS);

    const updated = { ...state, selfStream: false };
    // In a DM or a group their sources include the camera: `applyRoomPermission` checks whether
    // it was taken away too, so as not to give it back when taking away the screen.
    await applyRoomPermission(updated, await sourcesFor(guildId, channelId, userId));
    await muteTracks(guildId, channelId, userId, RULES.screen.mute);
    await saveVoiceState(updated);
    await announceRevocation(infraction, until);
    return true;
  });
}

/**
 * Takes someone's camera away from the server. The camera is granted in the token
 * (docs/05), so first the revocation is recorded in Valkey (`camera:revoked`, 10 min),
 * which everything computing the room permission respects; then the permission without
 * `camera` is applied (LiveKit unpublishes the track it can no longer publish; just in case,
 * it's also muted) and they're told why. Their voice state doesn't change: `selfVideo` isn't
 * used (camera on or off is counted by LiveKit: docs/05), and the others see the track
 * disappear. If they were no longer in that channel, it does nothing.
 */
export async function revokeCamera(infraction: Violation): Promise<boolean> {
  const { guildId, channelId, userId } = infraction;
  return withLock(`voice:lock:${channelId}`, async () => {
    const state = await voiceStateIn(guildId, userId);
    if (state?.channelId !== channelId) return false;

    const until = new Date(Date.now() + REVOCATION_MS).toISOString();
    await valkey.set(CAMERA_KEYS.revoked(userId), until, 'PX', REVOCATION_MS);
    await applyRoomPermission(state, await sourcesFor(guildId, channelId, userId));
    await muteTracks(guildId, channelId, userId, RULES.camera.mute);
    await announceRevocation(infraction, until);
    return true;
  });
}

/** The sources their permissions give them in that channel (the camera, only in DMs and groups). */
export async function sourcesFor(guildId: string, channelId: string, userId: string) {
  const [theirs, isPrivate] = await Promise.all([
    resolvePermissions(db, {
      userId: BigInt(userId),
      guildId: BigInt(guildId),
      channelId: BigInt(channelId),
    }),
    isPrivateGuild(BigInt(guildId)),
  ]);
  return allowedVoiceSources(theirs?.permissions ?? 0n, isPrivate);
}

/** After taking it away: no pending warning nor witnesses, the reason to that user and the log. */
async function announceRevocation(infraction: Violation, until: string): Promise<void> {
  const { source, guildId, channelId, userId, allowed } = infraction;
  const rules = RULES[source];
  await valkey.del(rules.keys.warning(userId), rules.keys.witnesses(guildId, channelId, userId));
  await publishToUser(BigInt(userId), rules.events.revoked, {
    guildId,
    channelId,
    allowed,
    until,
  });
  logger.warn(
    { userId, guildId, channelId, source, origin: infraction.origin, until, ...infraction.details },
    `${rules.name} taken away for going over the plan's quality`,
  );
}

/**
 * The tracks of those sources still published after removing the permission, muted from
 * the server: the SFU stops forwarding them. If LiveKit has already unpublished them (the
 * usual when losing the permission), none are left.
 */
async function muteTracks(
  guildId: string,
  channelId: string,
  userId: string,
  sources: readonly TrackSource[],
) {
  const room = voiceRoomName(guildId, channelId);
  try {
    const participant = await roomService().getParticipant(room, userId);
    for (const track of participant.tracks) {
      if (!sources.includes(track.source)) continue;
      await roomService()
        .mutePublishedTrack(room, userId, track.sid, true)
        .catch(() => undefined);
    }
  } catch {
    // They're not in the LiveKit room: there's nothing to mute.
  }
}

/**
 * A viewer's report. They're recorded as a witness if what's measured goes over what's
 * allowed, and the infraction is confirmed if:
 *
 * - **two different viewers** have seen it in the last 90 s, or
 * - **they're the only one who can see it** (nobody else in the channel) and what's
 *   measured is clear (resolution or fps, not just bitrate: `isClearExcess`), or
 * - **what's declared** in LiveKit also goes over the limit.
 *
 * That way a malicious viewer doesn't cut anyone off just by making up a report, except
 * when they're alone with the streamer (docs/05 explains why that's accepted; in a DM it's
 * always so). `pistas`: the ones already asked of LiveKit (the route does it with the
 * camera, to know whether it's published); if not passed, they're only asked if needed.
 */
export async function assessReport(report: {
  readonly source: EnforcedSource;
  readonly guildId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly witness: string;
  readonly measured: VideoMeasurement;
  readonly allowed: VideoQuality;
  /** How many others are in the channel, not counting the streamer. */
  readonly viewers: number;
  readonly tracks?: readonly DeclaredTrack[] | null;
}): Promise<ViolationResult> {
  const { source, guildId, channelId, userId, witness, measured, allowed } = report;
  const rules = RULES[source];
  const excesses = rules.excesses(measured, allowed);
  if (excesses.length === 0) return 'none';

  const key = rules.keys.witnesses(guildId, channelId, userId);
  const now = Date.now();
  const result = await valkey
    .multi()
    .zadd(key, now, witness)
    .zremrangebyscore(key, 0, now - WITNESS_WINDOW_MS)
    .pexpire(key, WITNESS_WINDOW_MS)
    .zrange(key, 0, -1)
    .exec();
  const witnesses = (result?.[3]?.[1] as string[] | undefined) ?? [witness];

  let origin: ViolationOrigin | null = null;
  if (witnesses.length >= 2) origin = 'witnesses';
  else if (report.viewers <= 1 && isClearExcess(excesses)) origin = 'single-witness';
  else {
    const tracks =
      report.tracks === undefined
        ? await publishedTracks(guildId, channelId, userId)
        : report.tracks;
    if (declaredOf(source, tracks, allowed) === true) origin = 'declared';
  }
  if (origin === null) return 'none';

  return recordViolation({
    source,
    guildId,
    channelId,
    userId,
    allowed,
    origin,
    details: { excesses, measured, witnesses },
  });
}

/**
 * The LiveKit webhook's `track_published`: if it's a screen or a camera and what's declared
 * goes over what the plan allows, it counts as an infraction. After the warning no other
 * webhook arrives (quality can be changed without publishing again), so after the grace
 * period what's declared is checked again; viewers' reports still count meanwhile.
 */
export async function onVideoPublished(published: {
  readonly guildId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly track: DeclaredTrack;
}): Promise<ViolationResult> {
  const { guildId, channelId, userId, track } = published;
  const source = trackSource(track);
  if (source === null) return 'none';
  const allowed = await allowedQuality(source, BigInt(guildId), BigInt(userId));
  if (!declaredExceeds(track, allowed)) return 'none';
  const result = await recordViolation({
    source,
    guildId,
    channelId,
    userId,
    allowed,
    origin: 'declared',
    details: {
      declared: [track, ...track.layers].map(({ width, height }) => ({ width, height })),
    },
  });
  if (result === 'warned') {
    setTimeout(() => {
      void recheckDeclared(source, guildId, channelId, userId).catch((error: unknown) => {
        logger.error(
          { err: error, userId, source },
          'could not recheck what was declared after the warning',
        );
      });
    }, GRACE_AFTER_WARNING_MS + 1_000).unref();
  }
  return result;
}

/** After the warning's grace period: if they're still streaming and declaring too much, it's taken away. */
async function recheckDeclared(
  source: EnforcedSource,
  guildId: string,
  channelId: string,
  userId: string,
) {
  const state = await voiceStateIn(guildId, userId);
  if (state?.channelId !== channelId) return;
  if (source === 'screen' && !state.selfStream) return;
  const allowed = await allowedQuality(source, BigInt(guildId), BigInt(userId));
  if ((await declaredNow(source, guildId, channelId, userId, allowed)) !== true) return;
  await recordViolation({
    source,
    guildId,
    channelId,
    userId,
    allowed,
    origin: 'declared',
    details: { recheck: true },
  });
}

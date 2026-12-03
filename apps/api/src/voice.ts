/**
 * The common voice bits in the API (docs/05): reading and writing voice states in Valkey,
 * announcing them to the server, and what's asked of LiveKit (a participant's
 * permissions, taking them out of their room).
 *
 * The gateway writes the same states on join and leave; the API, on screen share and on
 * moderation. The shape is the same (\`VoiceState\`, in @klang/shared).
 */
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  VOICE_KEYS,
  voiceRoomName,
  type VoiceSource,
  type VoiceState,
  type VoiceStateEvent,
} from '@klang/shared';
import { RoomServiceClient, TrackSource } from 'livekit-server-sdk';

import { endCallIfEmpty } from './calls.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { valkey } from './valkey.js';
import { onChannelLeave } from './voice-status.js';

export const VOICE_SOURCES: Record<VoiceSource, TrackSource> = {
  microphone: TrackSource.MICROPHONE,
  camera: TrackSource.CAMERA,
  screen_share: TrackSource.SCREEN_SHARE,
  screen_share_audio: TrackSource.SCREEN_SHARE_AUDIO,
};

const SCREEN = new Set<VoiceSource>(['screen_share', 'screen_share_audio']);

/** Without the screen sources: they're granted separately, when pressing "Share your screen". */
export function withoutScreen(sources: readonly VoiceSource[]): VoiceSource[] {
  return sources.filter((source) => !SCREEN.has(source));
}

/**
 * Until when someone can't turn on the camera (ISO), for having had it taken away for
 * going over their plan's quality (docs/05, enforced camera quality; `enforced-quality.ts`). It
 * lives here, and not there, because everything that computes the room permission respects it
 * (`roomPermission`): the token, screen share, taking a screen away and joining the room (webhook).
 */
export const cameraRevokedKey = (userId: string): string => `camera:revoked:${userId}`;

/** Until when they can't turn on the camera (ISO), or null if they can. One Valkey read. */
export async function cameraRevokedUntil(userId: string): Promise<string | null> {
  return valkey.get(cameraRevokedKey(userId));
}

let service: RoomServiceClient | null = null;

/** LiveKit's room administration client (HTTP, not WebSocket). */
export function roomService(): RoomServiceClient {
  service ??= new RoomServiceClient(
    env.LIVEKIT_URL.replace(/^ws/, 'http'),
    env.LIVEKIT_API_KEY,
    env.LIVEKIT_API_SECRET,
  );
  return service;
}

function parse(raw: string | null): VoiceState | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as VoiceState;
  } catch {
    return null;
  }
}

export async function guildVoiceStates(guildId: bigint | string): Promise<VoiceState[]> {
  const values = await valkey.hvals(VOICE_KEYS.guild(guildId.toString()));
  return values.flatMap((raw) => parse(raw) ?? []);
}

/** Someone's voice state in a server, or null if they're not in voice there. */
export async function voiceStateIn(guildId: string, userId: string): Promise<VoiceState | null> {
  return parse(await valkey.hget(VOICE_KEYS.guild(guildId), userId));
}

/** Stores a state and announces it to the server. */
export async function saveVoiceState(state: VoiceState): Promise<void> {
  await valkey
    .multi()
    .hset(VOICE_KEYS.guild(state.guildId), state.userId, JSON.stringify(state))
    .set(VOICE_KEYS.user(state.userId), state.guildId)
    .exec();
  await publishToGuild(BigInt(state.guildId), GatewayEvent.VOICE_STATE_UPDATE, state);
}

/**
 * Announces that someone left a channel (before announcing them in another, if moved). Only
 * to whoever sees the channel they left (`visibleIn`, docs/03, voice): the leave carries
 * `channelId: null`, and to the whole server it told who had been in a private channel.
 */
export async function announceLeave(state: VoiceState): Promise<void> {
  const leave: VoiceStateEvent = {
    guildId: state.guildId,
    channelId: null,
    userId: state.userId,
    sessionId: state.sessionId,
  };
  await publishToGuild(BigInt(state.guildId), GatewayEvent.VOICE_STATE_UPDATE, leave, {
    visibleIn: state.channelId,
  });
}

/** Takes someone out of their LiveKit room. If they were no longer there, nothing happens. */
export async function removeFromRoom(state: Pick<VoiceState, 'guildId' | 'channelId' | 'userId'>) {
  await roomService()
    .removeParticipant(voiceRoomName(state.guildId, state.channelId), state.userId)
    .catch(() => undefined);
}

/**
 * Takes someone out of a guild's voice: their state, the event and their LiveKit room.
 * Disconnecting (moderation), kicking and banning use it, and so does losing access
 * (voice-access.ts). With `channelId`, only if they're in that channel. If they were the
 * last one in a DM's or group's call, it ends.
 */
export async function removeFromVoice(
  guildId: string,
  userId: string,
  channelId?: string,
): Promise<VoiceState | null> {
  const state = await voiceStateIn(guildId, userId);
  if (!state) return null;
  if (channelId !== undefined && state.channelId !== channelId) return null;
  await valkey.multi().hdel(VOICE_KEYS.guild(guildId), userId).del(VOICE_KEYS.user(userId)).exec();
  await announceLeave(state);
  await removeFromRoom(state);
  // If they were the last one, the channel's status goes with the call (docs/05).
  await onChannelLeave(guildId, state.channelId);
  await endCallIfEmpty(guildId, state.channelId);
  return state;
}

/**
 * What someone can do in their LiveKit room, according to their permissions and what a
 * moderator has set on them: server-muted, no microphone; deafened, receiving nothing.
 * It's what enforces it even if the client is modified.
 *
 * `canPublishData` always goes (since 0.0.16): clients share the end-to-end encryption
 * keys through data messages (docs/05). It's the only thing going through there: chat
 * still goes through our gateway. Muted or deafened also need it: whoever doesn't speak
 * still hands out their key (if their voice is given back, they don't reconnect), and
 * whoever doesn't hear asks for the others'.
 *
 * `cameraRevoked`: their camera was taken away for going over their plan's quality and
 * the penalty isn't over yet (`cameraRevokedUntil`): without the `camera` source, even if
 * their permissions grant it. The caller reads that key; otherwise, the next permission
 * change would give it back.
 */
export function roomPermission(
  sources: readonly VoiceSource[],
  state: Pick<VoiceState, 'mute' | 'deaf' | 'selfStream'> | null,
  { cameraRevoked = false }: { readonly cameraRevoked?: boolean } = {},
) {
  const allowed = (state?.selfStream ? sources : withoutScreen(sources)).filter(
    (source) =>
      !(state?.mute && source === 'microphone') && !(cameraRevoked && source === 'camera'),
  );
  return {
    canSubscribe: !(state?.deaf ?? false),
    canPublish: allowed.length > 0,
    canPublishData: true,
    canPublishSources: allowed.map((source) => VOICE_SOURCES[source]),
  };
}

/**
 * Applies that permission to someone already in the room (if they haven't arrived yet,
 * nothing happens). If their sources include the camera (a DM or a group), it first checks
 * whether it was taken away: one Valkey read, only then.
 */
export async function applyRoomPermission(
  state: VoiceState,
  sources: readonly VoiceSource[],
): Promise<void> {
  const cameraRevoked =
    sources.includes('camera') && (await cameraRevokedUntil(state.userId)) !== null;
  await roomService()
    .updateParticipant(voiceRoomName(state.guildId, state.channelId), state.userId, {
      permission: roomPermission(sources, state, { cameraRevoked }),
    })
    .catch(() => undefined);
}

/**
 * A short lock in Valkey: counting the screens and granting one more (or applying a
 * moderation, or taking a screen away) has to be atomic, or two requests at once would
 * step on each other.
 */
export async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 2_000;
  while ((await valkey.set(key, '1', 'PX', 3_000, 'NX')) === null) {
    if (Date.now() > deadline) throw new ApiError(ErrorCode.RATE_LIMITED, 429);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    return await work();
  } finally {
    await valkey.del(key);
  }
}

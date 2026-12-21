/**
 * Voice: who is in which channel, and what their LiveKit room is called (docs/05).
 *
 * Voice state lives in our gateway, not in LiveKit: LiveKit only carries the audio. That
 * way the list of who's in a channel comes out instantly, without waiting for anyone to
 * connect to the SFU.
 */
import { z } from 'zod';

import { Permission, has } from './permissions.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

export const voiceStateSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  userId: snowflakeSchema,
  /** The gateway session that's in voice: one person, one voice connection. */
  sessionId: z.string(),
  selfMute: z.boolean(),
  selfDeaf: z.boolean(),
  selfVideo: z.boolean(),
  selfStream: z.boolean(),
  /** Muted or deafened by a moderator (MUTE_MEMBERS / DEAFEN_MEMBERS). */
  mute: z.boolean(),
  deaf: z.boolean(),
  /**
   * Who they are, to paint them without waiting for the member list (which loads on
   * demand). It's taken on joining: if they change their name mid-call, it shows when
   * they join again.
   */
  user: publicUserSchema,
  /**
   * Since when there have been people in the channel without interruption (ISO). Whoever
   * joins inherits it from whoever was already there; in an empty channel, it starts on
   * joining. It's the room's timer.
   */
  channelSince: z.string(),
});

export type VoiceState = z.infer<typeof voiceStateSchema>;

/**
 * The event: a state, or a leave (`channelId: null`). The leave carries just enough to know
 * whose and from where.
 */
export type VoiceStateEvent =
  | VoiceState
  | {
      readonly guildId: string;
      readonly channelId: null;
      readonly userId: string;
      readonly sessionId: string;
    };

/** What the API returns when asked to join: what to connect to LiveKit with. */
export const voiceTokenSchema = z.object({
  url: z.string(),
  token: z.string(),
  room: z.string(),
  /**
   * Only if your camera was revoked for going above your plan's quality and you can't turn
   * it back on yet (docs/05, enforced camera quality): until
   * when (ISO). Meanwhile, the token doesn't include the camera; with this the client says why.
   */
  cameraSuspendedUntil: z.string().optional(),
});

export type VoiceToken = z.infer<typeof voiceTokenSchema>;

/**
 * What the client sends when asking for the token. `e2ee: true` says it encrypts end to
 * end (since 0.0.16, docs/05): an older client doesn't send it, wouldn't encrypt or decrypt,
 * and the API answers `CLIENT_OUTDATED` so it doesn't mix into an encrypted call.
 */
export const requestVoiceTokenSchema = z.object({ e2ee: z.literal(true) });

export type RequestVoiceToken = z.infer<typeof requestVoiceTokenSchema>;

/** Deterministic room name of a voice channel (docs/05). */
export function voiceRoomName(guildId: string, channelId: string): string {
  return `voice:${guildId}:${channelId}`;
}

/** Why a voice channel can't be joined. */
export type VoiceJoinDenial = 'not-voice' | 'no-permission' | 'full';

/**
 * Whether someone can join a voice channel. The same rule in the gateway (which records
 * the state) and in the API (which issues the token): if one said yes and the other no,
 * there'd be people listening without showing up in the list.
 *
 * The people limit doesn't count for whoever is already inside (muting yourself can't
 * kick you out) nor for whoever can move others, who doesn't respect it in Discord either.
 */
export function voiceJoinDenial(input: {
  readonly type: string;
  /**
   * Whether it's a DM or a group. There are no voice channels there: the call is the one
   * of the conversation's only channel, which is a text one.
   */
  readonly isPrivate?: boolean;
  readonly permissions: bigint;
  readonly userLimit: number | null;
  readonly occupants: number;
  readonly alreadyInside: boolean;
}): VoiceJoinDenial | null {
  const isCall = input.isPrivate === true && input.type === 'text';
  if (input.type !== 'voice' && !isCall) return 'not-voice';
  if (
    !has(input.permissions, Permission.VIEW_CHANNEL) ||
    !has(input.permissions, Permission.CONNECT)
  ) {
    return 'no-permission';
  }
  const limit = input.userLimit ?? 0;
  if (
    limit > 0 &&
    input.occupants >= limit &&
    !input.alreadyInside &&
    !has(input.permissions, Permission.MOVE_MEMBERS)
  ) {
    return 'full';
  }
  return null;
}

/**
 * Voice moderation (docs/05): server mute or deafen, move to another channel (`channelId`)
 * or disconnect (`channelId: null`). At least one thing.
 */
export const moderateVoiceSchema = z
  .object({
    mute: z.boolean().optional(),
    deaf: z.boolean().optional(),
    channelId: snowflakeSchema.nullable().optional(),
  })
  .refine(
    (change) =>
      change.mute !== undefined || change.deaf !== undefined || change.channelId !== undefined,
    { message: 'There’s nothing to change.' },
  );

export type ModerateVoice = z.infer<typeof moderateVoiceSchema>;

/** The permissions needed, in the channel where the person is, for that change. */
export function permissionsToModerate(change: ModerateVoice): bigint[] {
  return [
    ...(change.mute === undefined ? [] : [Permission.MUTE_MEMBERS]),
    ...(change.deaf === undefined ? [] : [Permission.DEAFEN_MEMBERS]),
    ...(change.channelId === undefined ? [] : [Permission.MOVE_MEMBERS]),
  ];
}

/**
 * Whether the moderator can take someone **to** that channel, with their permissions there:
 * `MOVE_MEMBERS` is needed and being able to join themselves (`VIEW_CHANNEL` and
 * `CONNECT`), as in Discord. Without the latter, moving would be a way to put people in a
 * room you have no access to. The same rule in the API and in the interface (the "Move to"
 * menu and the channels someone can be dropped into when dragging them).
 */
export function canMoveTo(targetPermissions: bigint): boolean {
  return (
    has(targetPermissions, Permission.MOVE_MEMBERS) &&
    has(targetPermissions, Permission.VIEW_CHANNEL) &&
    has(targetPermissions, Permission.CONNECT)
  );
}

/** What can be published in LiveKit, with the names of its sources. */
export type VoiceSource = 'microphone' | 'camera' | 'screen_share' | 'screen_share_audio';

/**
 * Which sources are granted in the token: never a generic `canPublish: true` (docs/05).
 * Without SPEAK you join to listen, without a microphone.
 *
 * The camera only in DMs and groups (`isPrivate`): in server voice channels it's out of
 * scope (docs/00), even if a role has VIDEO.
 */
export function allowedVoiceSources(permissions: bigint, isPrivate = false): VoiceSource[] {
  return [
    ...(has(permissions, Permission.SPEAK) ? (['microphone'] as const) : []),
    ...(isPrivate && has(permissions, Permission.VIDEO) ? (['camera'] as const) : []),
    ...(has(permissions, Permission.SCREEN_SHARE)
      ? (['screen_share', 'screen_share_audio'] as const)
      : []),
  ];
}

/**
 * Someone's live gateway sessions (a set in Valkey). The gateway writes them with every
 * heartbeat; the API looks at them to know whether a voice state has been orphaned
 * (LiveKit webhooks).
 */
export function presenceSessionsKey(userId: string): string {
  return `presence:sessions:${userId}`;
}

/**
 * Someone's effective presence (a hash with `status` and `since`). The gateway writes it;
 * the API reads it to count who's online in an invite's preview.
 */
export function presenceKey(userId: string): string {
  return `presence:${userId}`;
}

/**
 * A Better Auth session with a live gateway connection right now (docs/02, the phone's
 * notifications): the connection's id, with the presence's expiry. The gateway writes it on
 * entering and with every heartbeat and deletes it when that connection closes; the API reads it
 * to know a phone has the app open (no notification goes to it then).
 */
export function liveSessionKey(authSessionId: string): string {
  return `gw:live:${authSessionId}`;
}

/**
 * Where it's stored in Valkey (docs/01). Per server and not per channel: the READY needs
 * those of all of someone's servers, and this way it's one read per server.
 */
export const VOICE_KEYS = {
  /** Hash `userId → VoiceState` of a server. */
  guild: (guildId: string): string => `voice:guild:${guildId}`,
  /** Where someone is: `guildId`. One person, one voice channel. */
  user: (userId: string): string => `voice:user:${userId}`,
  /**
   * The channels that have a status (docs/05, voice channel status): a set of ids.
   * When the last one leaves, the gateway takes it out of here and only if it was there
   * asks the APIs to clear it (`emptied`); that way a channel without a status emptying
   * (the normal case) costs nothing. It's a hint, not the truth: if Valkey is emptied, the
   * API's sweep looks at Postgres.
   */
  withStatus: 'voice:with-status',
  /**
   * The pub/sub channel the gateway uses to tell the APIs that a channel with a status has
   * emptied: `{ guildId, channelId }`. The gateway doesn't write to Postgres (docs/01): an
   * API deletes it, the one that takes the lock, and emits the event.
   */
  emptied: 'voice:status:emptied',
} as const;

/** Why a screen share can't be started. */
export type ScreenShareDenial = 'no-permission' | 'not-inside' | 'plan-limit';

/**
 * Whether someone can start sharing their screen in the channel they're in.
 *
 * The limit is per channel and depends on the server's plan (`maxSimultaneousStreams`):
 * it's bandwidth, which is what costs us money. Whoever is already sharing doesn't count
 * against themselves (asking again can't fail).
 */
export function screenShareDenial(input: {
  readonly permissions: bigint;
  readonly inside: boolean;
  readonly sharingInChannel: number;
  readonly alreadySharing: boolean;
  readonly max: number;
}): ScreenShareDenial | null {
  if (!input.inside) return 'not-inside';
  if (!has(input.permissions, Permission.SCREEN_SHARE)) return 'no-permission';
  if (!input.alreadySharing && input.sharingInChannel >= input.max) {
    return 'plan-limit';
  }
  return null;
}

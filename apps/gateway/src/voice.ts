/**
 * Voice states: who is in which channel (docs/05).
 *
 * They live in Valkey, not in LiveKit. LiveKit only carries the audio; the list of who is
 * inside comes from here, and that's why it shows up instantly, before anyone has finished
 * connecting to the SFU.
 *
 * Like all presence, it's ephemeral and rebuildable: if Valkey is emptied, people vanish
 * from the channels and show up again when they rejoin.
 */
import { and, eq, inArray, ne, or, schema } from '@klang/db';
import { GatewayEvent, type ClientVoiceStateUpdate } from '@klang/protocol';
import {
  VOICE_KEYS,
  voiceJoinDenial,
  type PublicUser,
  type VoiceState,
  type VoiceStateEvent,
} from '@klang/shared';

import { onCallJoin, onCallLeave, channelHasPeople } from './calls.js';
import { db } from './db.js';
import { removeFromRoom } from './livekit.js';
import { logger } from './logger.js';
import { permissions } from './permissions.js';
import { isSessionAlive } from './presence.js';
import { toPublicUser } from './ready.js';
import { captureError } from './sentry.js';
import { valkey } from './valkey.js';

/**
 * The servers suspended by the staff (phase 6): a Valkey set the API keeps
 * (`SUSPENDED_GUILDS`, apps/api/src/validity.ts) and rebuilds on startup.
 */
const SUSPENDED_GUILDS = 'guilds:suspended';

function parse(raw: string | null | undefined): VoiceState | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as VoiceState;
  } catch {
    return null;
  }
}

/** Where someone is right now, in any server. */
export async function voiceStateOf(userId: bigint): Promise<VoiceState | null> {
  const guildId = await valkey.get(VOICE_KEYS.user(userId.toString()));
  if (guildId === null) return null;
  return parse(await valkey.hget(VOICE_KEYS.guild(guildId), userId.toString()));
}

/**
 * The voice states of several servers, in one round trip, only of the channels that person
 * can see: the READY carries the same as what would arrive through events.
 */
export async function visibleVoiceStates(
  userId: bigint,
  guildIds: readonly bigint[],
): Promise<VoiceState[]> {
  if (guildIds.length === 0) return [];

  const pipeline = valkey.pipeline();
  for (const guildId of guildIds) pipeline.hvals(VOICE_KEYS.guild(guildId.toString()));
  const results = (await pipeline.exec()) ?? [];

  const all = results.flatMap(([, values]) =>
    Array.isArray(values) ? values.flatMap((raw) => parse(raw as string) ?? []) : [],
  );

  // All at once (Klang 0.0.27): they almost always come from the cache, but right after
  // connecting they may not, and one after another each one that isn't was a wait for Postgres.
  const canView = await Promise.all(
    all.map((state) => permissions.canView(userId, BigInt(state.guildId), BigInt(state.channelId))),
  );
  return all.filter((_, index) => canView[index]);
}

async function save(state: VoiceState): Promise<void> {
  await valkey
    .multi()
    .hset(VOICE_KEYS.guild(state.guildId), state.userId, JSON.stringify(state))
    .set(VOICE_KEYS.user(state.userId), state.guildId)
    .exec();
}

async function remove(state: VoiceState): Promise<void> {
  await valkey
    .multi()
    .hdel(VOICE_KEYS.guild(state.guildId), state.userId)
    .del(VOICE_KEYS.user(state.userId))
    .exec();
}

/**
 * To the server, like any event. A leave carries `channelId: null`, so the fanout can't
 * filter it by the channel: `visibleIn` (in the envelope, it doesn't reach the client) says
 * which channel it was, and only whoever sees that one gets it (docs/03, voice). Otherwise,
 * whoever couldn't see a private channel found out who had been inside when they left.
 */
async function publish(guildId: string, data: VoiceStateEvent, visibleIn?: string): Promise<void> {
  await valkey.publish(
    `guild:${guildId}`,
    JSON.stringify({
      event: GatewayEvent.VOICE_STATE_UPDATE,
      data,
      ...(visibleIn === undefined ? {} : { visibleIn }),
    }),
  );
}

/** Someone leaving a channel, as an event. */
function leaveEvent(state: VoiceState): VoiceStateEvent {
  return {
    guildId: state.guildId,
    channelId: null,
    userId: state.userId,
    sessionId: state.sessionId,
  };
}

/**
 * Takes someone out of voice and announces it. Also out of the LiveKit room: otherwise,
 * with the token they already had, they'd keep hearing without showing in the list. If they
 * were the last one in a DM or group call, it closes it.
 */
export async function removeFromVoice(state: VoiceState): Promise<void> {
  await remove(state);
  await publish(state.guildId, leaveEvent(state), state.channelId);
  // On reload they leave and rejoin the same channel with the same LiveKit identity: if
  // they're already recorded there again, they're not removed (it would kick the new one).
  const now = await voiceStateOf(BigInt(state.userId));
  if (now?.channelId !== state.channelId) {
    removeFromRoom(state.guildId, state.channelId, state.userId);
  }
  const anyoneLeft = await channelHasPeople(state);
  await onCallLeave(state, anyoneLeft);
  if (!anyoneLeft) await clearChannelStatus(state);
}

/**
 * The channel has been left empty: its status goes with the call (docs/05, voice
 * channel status), as in Discord. Only if the channel had one (the Valkey set says so, and
 * `SREM` makes only one notify even if two leave at the same time) are the APIs asked to
 * clear it: the gateway doesn't write to Postgres anything but the end of calls (docs/01).
 * If this notice is lost (the gateway goes down right here, no API is listening), the API's
 * sweep fixes it in under a minute.
 */
async function clearChannelStatus(state: VoiceState): Promise<void> {
  if ((await valkey.srem(VOICE_KEYS.withStatus, state.channelId)) === 0) return;
  const notice = JSON.stringify({ guildId: state.guildId, channelId: state.channelId });
  await valkey.publish(VOICE_KEYS.emptied, notice);
}

/**
 * Handles an op 4. Returns the state the person ends up with (null: out), which is what
 * they're told back if what they asked for couldn't be done.
 *
 * When switching channels, leaving the old one is published first and then joining the new
 * one. With a single event, whoever can't see the new channel would get nothing and would
 * keep seeing that person in the old one forever.
 */
export async function changeVoiceState(
  userId: bigint,
  sessionId: string,
  request: ClientVoiceStateUpdate,
): Promise<{ accepted: boolean; state: VoiceState | null }> {
  const current = await voiceStateOf(userId);

  if (request.channelId === null) {
    if (current) await removeFromVoice(current);
    return { accepted: true, state: null };
  }

  const sameChannel =
    current !== null &&
    current.guildId === request.guildId &&
    current.channelId === request.channelId;

  // Nothing changes (the same session, channel and self-mute): nothing is written or fanned
  // out. Each op 4 is an event to the whole server, and resending the same one in a loop
  // was thousands of frames for nothing (0.0.22).
  if (
    sameChannel &&
    current.sessionId === sessionId &&
    current.selfMute === (request.selfMute || request.selfDeaf) &&
    current.selfDeaf === request.selfDeaf
  ) {
    return { accepted: true, state: current };
  }

  const guildId = BigInt(request.guildId);
  const channelId = BigInt(request.channelId);

  const gm = schema.guildMembers;
  const [[channel], suspended] = await Promise.all([
    db
      .select({
        type: schema.channels.type,
        userLimit: schema.channels.userLimit,
        guildType: schema.guilds.type,
        // What a moderator set stays until they lift it (docs/05, voice moderation).
        serverMute: gm.isMutedByServer,
        serverDeaf: gm.isDeafenedByServer,
      })
      .from(schema.channels)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
      .leftJoin(gm, and(eq(gm.guildId, schema.channels.guildId), eq(gm.userId, userId)))
      .where(and(eq(schema.channels.id, channelId), eq(schema.channels.guildId, guildId)))
      .limit(1),
    valkey.sismember(SUSPENDED_GUILDS, request.guildId),
  ]);
  // A server suspended by the staff doesn't exist for anyone, its voice included.
  if (!channel || suspended === 1) return { accepted: false, state: current };
  const isPrivate = channel.guildType !== 'server';
  const noCall = channel.guildType === 'dm' && (await dmClosedToCalls(userId, guildId));

  const alreadyInside = sameChannel
    ? []
    : (await valkey.hvals(VOICE_KEYS.guild(request.guildId)))
        .map((raw) => parse(raw))
        .filter(
          (state): state is VoiceState =>
            state?.channelId === request.channelId && state.userId !== userId.toString(),
        );
  const inChannel = alreadyInside.length;

  const reason = voiceJoinDenial({
    type: channel.type,
    isPrivate,
    // In a DM with a block (either way) or with a bot there's no `CONNECT`, as for the API's
    // token (docs/04, docs/05): without this, whoever was blocked showed up in the call of who
    // blocked them, and whoever called a bot showed up in a call nobody would ever answer.
    permissions: noCall ? 0n : await permissions.permissionsIn(userId, guildId, channelId),
    userLimit: channel.userLimit,
    occupants: inChannel,
    alreadyInside: sameChannel,
  });
  if (reason) return { accepted: false, state: current };

  // Switches channel (or server): first leaves the old one.
  if (current && !sameChannel) await removeFromVoice(current);

  // What an op 4 doesn't change (camera, screen, moderation) is kept if they stay in the
  // same channel; when switching channels it starts from scratch.
  const previous = sameChannel ? current : null;
  const sameServer = current?.guildId === request.guildId ? current : null;
  const user = previous?.user ?? (await publicUserOf(userId));
  // Since when there are people: inherited from whoever was already there (the oldest, in
  // case some old state doesn't carry it); in an empty channel, it starts now.
  const since =
    previous?.channelSince ??
    alreadyInside
      .map((state) => state.channelSince)
      .filter(Boolean)
      .sort()[0] ??
    new Date().toISOString();
  if (!user) return { accepted: false, state: current };
  const next: VoiceState = {
    guildId: request.guildId,
    channelId: request.channelId,
    userId: userId.toString(),
    sessionId,
    // Deafened implies muted: whoever can't hear shouldn't talk without knowing it.
    selfMute: request.selfMute || request.selfDeaf,
    selfDeaf: request.selfDeaf,
    selfVideo: previous?.selfVideo ?? false,
    selfStream: previous?.selfStream ?? false,
    // What a moderator sets carries over when switching channels within the server, and
    // when leaving and coming back (it's in `guild_members` until they lift it): otherwise,
    // leaving would be enough to get rid of it. The state's too, for one set before 0.0.22.
    mute: (sameServer?.mute ?? false) || (channel.serverMute ?? false),
    deaf: (sameServer?.deaf ?? false) || (channel.serverDeaf ?? false),
    user,
    channelSince: since,
  };

  await save(next);
  await publish(next.guildId, next);
  if (isPrivate && !sameChannel) await onCallJoin(next);
  return { accepted: true, state: next };
}

/**
 * A connection has closed: if it was in voice, it gets a grace period to resume before
 * being removed. A WebSocket drop doesn't cut the audio (it goes through LiveKit), and
 * kicking someone out of the call over a network blip would be worse than the failure.
 */
export const RECONNECT_GRACE_MS = 20_000;

export async function onSessionClosed(userId: bigint, sessionId: string): Promise<void> {
  const current = await voiceStateOf(userId);
  if (current?.sessionId !== sessionId) return;

  setTimeout(() => {
    void (async () => {
      if (await isSessionAlive(userId, sessionId)) return;
      const now = await voiceStateOf(userId);
      // If meanwhile they joined from another session, that one rules.
      if (now?.sessionId === sessionId) await removeFromVoice(now);
    })().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to take a closed session out of voice');
      captureError(error, 'voice');
    });
  }, RECONNECT_GRACE_MS).unref();
}

/**
 * Whether a DM can't have a call: there's a block between the two, or the other one is a bot
 * (a bot never answers; the API refuses its token and its ringing the same way). Both reads at
 * once, so a DM's join waits for one round trip, as before.
 */
async function dmClosedToCalls(userId: bigint, guildId: bigint): Promise<boolean> {
  const [blocked, withBot] = await Promise.all([
    blockedInDm(userId, guildId),
    botInDm(userId, guildId),
  ]);
  return blocked || withBot;
}

/**
 * Whether the other member of a DM is a bot. By the primary key of `guild_members` (its
 * `guild_id`, two rows) and the users' one.
 */
async function botInDm(userId: bigint, guildId: bigint): Promise<boolean> {
  const gm = schema.guildMembers;
  const [row] = await db
    .select({ bot: schema.users.bot })
    .from(gm)
    .innerJoin(schema.users, eq(schema.users.id, gm.userId))
    .where(and(eq(gm.guildId, guildId), ne(gm.userId, userId)))
    .limit(1);
  return row?.bot === true;
}

/**
 * Whether there's a block between someone and the other person of a DM, either way. One
 * query, by the primary key of `relationships` (`user_id`, `target_id`) both ways.
 */
async function blockedInDm(userId: bigint, guildId: bigint): Promise<boolean> {
  const r = schema.relationships;
  const other = db
    .select({ id: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), ne(schema.guildMembers.userId, userId)));
  const [row] = await db
    .select({ type: r.type })
    .from(r)
    .where(
      and(
        eq(r.type, 'blocked'),
        or(
          and(eq(r.userId, userId), inArray(r.targetId, other)),
          and(eq(r.targetId, userId), inArray(r.userId, other)),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Someone's public profile, to travel with their voice state. */
async function publicUserOf(userId: bigint): Promise<PublicUser | null> {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  return row ? toPublicUser(row) : null;
}

/**
 * Whoever can no longer be in a voice channel leaves it (0.0.22, docs/05).
 *
 * The gateway checks `VIEW_CHANNEL` and `CONNECT` when someone joins (op 4) and the API when
 * handing out the token, but nothing looked again afterwards: someone removed from a group,
 * or whose role or the channel's overwrites stopped letting them in, stayed in the call, with
 * their voice state in Valkey (so the `participant_joined` webhook let them back in with a
 * fresh token) and listening to an end-to-end encrypted call whose keys only rotate when
 * someone leaves LiveKit. Now every permission invalidation (`invalidatePermissions`) looks
 * at who is in voice in that guild, and whoever no longer may is taken out: state, event and
 * LiveKit room (`removeFromVoice`), which is what rotates the keys for the rest.
 *
 * Cost: one Valkey read per invalidation (who is in voice there; almost always nobody).
 * With people inside, in a server, the permissions of everyone in each channel in **one**
 * batch (`resolveForManyWithValidity`); in a DM or a group (ten people at most), each one's
 * access as the API's token sees it (`requireChannelAccess`: membership, closed or blocked DM).
 */
import { resolveForManyWithValidity } from '@klang/db';
import { Permission, has, type VoiceState } from '@klang/shared';

import { isPrivateGuild } from './calls.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { requireChannelAccess } from './permissions.js';
import { guildVoiceStates, removeFromVoice } from './voice.js';

function canBeInVoice(permissions: bigint): boolean {
  return has(permissions, Permission.VIEW_CHANNEL) && has(permissions, Permission.CONNECT);
}

/** Their permissions in the channel of a DM or group, or 0 if they no longer reach it. */
async function privatePermissions(state: VoiceState): Promise<bigint> {
  try {
    return (await requireChannelAccess(BigInt(state.channelId), BigInt(state.userId))).permissions;
  } catch (error) {
    if (error instanceof ApiError) return 0n;
    throw error;
  }
}

/**
 * Takes out of voice, in that guild, whoever can no longer be in their channel. With
 * `userId`, only that person (the invalidation was only about them). Returns who left.
 */
export async function evictWithoutVoiceAccess(guildId: bigint, userId?: bigint): Promise<string[]> {
  const states = (await guildVoiceStates(guildId)).filter(
    (state) => userId === undefined || state.userId === userId.toString(),
  );
  if (states.length === 0) return [];

  const leaving: VoiceState[] = [];
  if (await isPrivateGuild(guildId)) {
    for (const state of states) {
      if (!canBeInVoice(await privatePermissions(state))) leaving.push(state);
    }
  } else {
    const byChannel = new Map<string, VoiceState[]>();
    for (const state of states) {
      byChannel.set(state.channelId, [...(byChannel.get(state.channelId) ?? []), state]);
    }
    for (const [channelId, inside] of byChannel) {
      const resolved = await resolveForManyWithValidity(db, {
        guildId,
        channelId: BigInt(channelId),
        userIds: inside.map((state) => BigInt(state.userId)),
      });
      for (const state of inside) {
        if (!canBeInVoice(resolved.get(state.userId)?.permissions ?? 0n)) leaving.push(state);
      }
    }
  }

  for (const state of leaving) {
    // Only if they're still in that channel: if they moved meanwhile, that one rules.
    await removeFromVoice(state.guildId, state.userId, state.channelId);
  }
  return leaving.map((state) => state.userId);
}

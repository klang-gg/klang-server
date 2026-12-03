/**
 * Calls in DMs and groups, on the gateway side (docs/05).
 *
 * The API starts it when handing out the first token; here people are seen joining and
 * leaving, so here the ringing stops for whoever joins and the call is closed when the
 * last one leaves. Closing it is the **gateway's only write to Postgres** (docs/01): it
 * records in the `call_started` message when it ended and who joined.
 */
import { eq, schema } from '@klang/db';
import { GatewayEvent, type CallDeletePayload } from '@klang/protocol';
import { CALL_KEYS, VOICE_KEYS, stopRinging, type Call, type VoiceState } from '@klang/shared';

import { db } from './db.js';
import { valkey } from './valkey.js';

function parse(raw: string | null): Call | null {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Call;
  } catch {
    return null;
  }
}

async function publish(guildId: string, event: GatewayEvent, data: unknown): Promise<void> {
  await valkey.publish(`guild:${guildId}`, JSON.stringify({ event, data }));
}

/** The ongoing calls of some channels (those of someone's DMs and groups). */
export async function callsOf(channelIds: readonly string[]): Promise<Call[]> {
  if (channelIds.length === 0) return [];
  const values = await valkey.mget(...channelIds.map((id) => CALL_KEYS.call(id)));
  return values.flatMap((raw) => parse(raw) ?? []);
}

/** Someone has joined the call: it stops ringing for them and they count as a participant. */
export async function onCallJoin(state: VoiceState): Promise<void> {
  const key = CALL_KEYS.call(state.channelId);
  const call = parse(await valkey.get(key));
  if (!call) return;

  await valkey.sadd(CALL_KEYS.participants(state.channelId), state.userId);
  if (!call.ringing.some((r) => r.userId === state.userId)) return;

  const updated = stopRinging(call, state.userId);
  // KEEPTTL: the safety expiry was set by the API when creating it.
  await valkey.set(key, JSON.stringify(updated), 'KEEPTTL');
  await publish(call.guildId, GatewayEvent.CALL_UPDATE, updated);
}

/** Whether anyone is left in the channel of a state that has just left. */
export async function channelHasPeople(state: VoiceState): Promise<boolean> {
  return (await valkey.hvals(VOICE_KEYS.guild(state.guildId))).some((raw) => {
    try {
      return (JSON.parse(raw) as VoiceState).channelId === state.channelId;
    } catch {
      return false;
    }
  });
}

/**
 * Someone has left a channel: if it was the call of a DM or group and nobody is left
 * (`anyoneLeft`, from `channelHasPeople`), it's closed. GETDEL makes only one of them close it
 * even if two leave at the same time.
 */
export async function onCallLeave(state: VoiceState, anyoneLeft: boolean): Promise<void> {
  if (anyoneLeft) return;

  const call = parse(await valkey.getdel(CALL_KEYS.call(state.channelId)));
  if (!call) return;
  const key = CALL_KEYS.participants(state.channelId);
  const participants = await valkey.smembers(key);
  await valkey.del(key);

  const end = new Date();
  await db
    .update(schema.messages)
    .set({ callEndedAt: end, callParticipantIds: participants.map(BigInt) })
    .where(eq(schema.messages.id, BigInt(call.messageId)));

  const payload: CallDeletePayload = {
    guildId: call.guildId,
    channelId: call.channelId,
    messageId: call.messageId,
    call: { endedAt: end.toISOString(), participantIds: participants },
  };
  await publish(call.guildId, GatewayEvent.CALL_DELETE, payload);
}

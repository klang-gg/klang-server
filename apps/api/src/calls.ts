/**
 * Calls in DMs and groups, on the API side (docs/05).
 *
 * The call starts when the first one gets their token: here the `call_started` message is
 * created (Postgres first) and the others are rung. The gateway stops the
 * ringing for whoever joins, since it's the one that sees it; and the one that ends the
 * call, when the last one leaves, is also the gateway (docs/01).
 */
import { eq, schema } from '@klang/db';
import { GatewayEvent, type CallDeletePayload } from '@klang/protocol';
import {
  CALL_KEYS,
  GROUP_MAX_MEMBERS,
  VOICE_KEYS,
  stopRinging,
  ring,
  type Call,
  type VoiceState,
} from '@klang/shared';

import { db } from './db.js';
import { publishToGuild } from './gateway.js';
import { createMessage } from './messages.js';
import { valkey } from './valkey.js';

/** If everything goes down, the call doesn't stay in Valkey forever. */
const TTL_SECONDS = 24 * 60 * 60;

export async function callOf(channelId: string): Promise<Call | null> {
  const raw = await valkey.get(CALL_KEYS.call(channelId));
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as Call;
  } catch {
    return null;
  }
}

async function save(call: Call): Promise<void> {
  await valkey.set(CALL_KEYS.call(call.channelId), JSON.stringify(call), 'EX', TTL_SECONDS);
}

/** Who is inside a channel's call right now. */
async function inside(guildId: string, channelId: string): Promise<Set<string>> {
  const values = await valkey.hvals(VOICE_KEYS.guild(guildId));
  const ids = new Set<string>();
  for (const raw of values) {
    try {
      const state = JSON.parse(raw) as VoiceState;
      if (state.channelId === channelId) ids.add(state.userId);
    } catch {
      // An unreadable state doesn't count.
    }
  }
  return ids;
}

async function members(guildId: bigint): Promise<string[]> {
  const rows = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, guildId))
    .limit(GROUP_MAX_MEMBERS);
  return rows.map((row) => row.userId.toString());
}

/** A short lock: two people joining at once can't start two calls. */
async function withLock<T>(channelId: string, work: () => Promise<T>): Promise<T> {
  const key = `call:lock:${channelId}`;
  const deadline = Date.now() + 2_000;
  while ((await valkey.set(key, '1', 'PX', 3_000, 'NX')) === null) {
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  try {
    return await work();
  } finally {
    await valkey.del(key);
  }
}

/**
 * Someone has joined a DM's or group's call (they already have their voice state). If
 * there was no call, it starts: a message in the conversation and ringing for the others.
 */
export async function onCallJoin(input: {
  readonly guildId: bigint;
  readonly channelId: string;
  readonly userId: bigint;
}): Promise<void> {
  const { channelId } = input;
  const guildId = input.guildId.toString();
  const me = input.userId.toString();

  await withLock(channelId, async () => {
    const participants = CALL_KEYS.participants(channelId);
    await valkey.multi().sadd(participants, me).expire(participants, TTL_SECONDS).exec();

    if ((await callOf(channelId)) !== null) return;

    const message = await createMessage({
      channelId: BigInt(channelId),
      guildId: input.guildId,
      authorId: input.userId,
      content: '',
      type: 'call_started',
    });
    await publishToGuild(input.guildId, GatewayEvent.MESSAGE_CREATE, message);

    const already = await inside(guildId, channelId);
    const toRing = (await members(input.guildId)).filter((id) => id !== me && !already.has(id));
    const call = ring(
      {
        guildId,
        channelId,
        messageId: message.id,
        startedBy: me,
        startedAt: message.createdAt,
        ringing: [],
      } satisfies Call,
      toRing,
    );
    await save(call);
    await publishToGuild(input.guildId, GatewayEvent.CALL_CREATE, call);
  });
}

/**
 * Ringing (again) whoever isn't inside: everyone, or the ones given. Only someone in the
 * call can do it.
 */
export async function ringAgain(input: {
  readonly guildId: bigint;
  readonly channelId: string;
  readonly userId: bigint;
  readonly targets?: readonly string[] | undefined;
}): Promise<Call | null> {
  const { channelId } = input;
  return withLock(channelId, async () => {
    const call = await callOf(channelId);
    if (!call) return null;
    const already = await inside(call.guildId, channelId);
    if (!already.has(input.userId.toString())) return null;

    const everyone = await members(input.guildId);
    const candidates = (input.targets ?? everyone).filter(
      (id) => everyone.includes(id) && !already.has(id),
    );
    const updated = ring(call, candidates);
    await save(updated);
    await publishToGuild(input.guildId, GatewayEvent.CALL_UPDATE, updated);
    return updated;
  });
}

/** Declining: stops ringing for whoever asks. */
export async function declineCall(input: {
  readonly guildId: bigint;
  readonly channelId: string;
  readonly userId: bigint;
}): Promise<void> {
  const { channelId } = input;
  await withLock(channelId, async () => {
    const call = await callOf(channelId);
    if (!call) return;
    const me = input.userId.toString();
    if (!call.ringing.some((r) => r.userId === me)) return;
    const updated = stopRinging(call, me);
    await save(updated);
    await publishToGuild(input.guildId, GatewayEvent.CALL_UPDATE, updated);
  });
}

/**
 * The API has taken someone out of a DM's or group's call (removed from the group, no longer
 * allowed in, the account deleted): if nobody is left, the call ends, as when the gateway
 * sees the last one leave (`onCallLeave`, apps/gateway/src/calls.ts), which is the usual
 * way. Without this, the call stayed "ongoing" until its expiry. GETDEL: if two leave at
 * once, only one closes it. Outside calls (a server's voice channel) it's one Valkey read.
 */
export async function endCallIfEmpty(guildId: string, channelId: string): Promise<void> {
  if ((await valkey.exists(CALL_KEYS.call(channelId))) === 0) return;
  if ((await inside(guildId, channelId)).size > 0) return;

  const raw = await valkey.getdel(CALL_KEYS.call(channelId));
  let call: Call | null = null;
  try {
    call = raw === null ? null : (JSON.parse(raw) as Call);
  } catch {
    call = null;
  }
  if (!call) return;
  const key = CALL_KEYS.participants(channelId);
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
  await publishToGuild(BigInt(call.guildId), GatewayEvent.CALL_DELETE, payload);
}

/** Whether a guild is a DM or a group, where the conversation's channel is used for calls. */
export async function isPrivateGuild(guildId: bigint): Promise<boolean> {
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  return guild !== undefined && guild.type !== 'server';
}

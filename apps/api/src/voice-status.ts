/**
 * A voice channel's status in the API (docs/05, voice channel status): setting it,
 * removing it when the channel empties because of something the API does (disconnecting,
 * moving, kicking, the LiveKit webhook) and the sweep that fixes whatever slipped through.
 *
 * **Where it's known that a channel is empty.** In Valkey's voice state, which is the truth
 * of who's inside (docs/05). The gateway writes it (joining, leaving, losing the session)
 * and so does the API (moderating): each one, when taking someone out, checks whether
 * people remain. The API removes the status itself; the gateway, which doesn't write to
 * Postgres (docs/01), asks for it through Valkey (`VOICE_KEYS.vaciar`) and the API that
 * takes the lock removes it. If that notice gets lost —the gateway goes down in between,
 * no API is listening at that moment, Valkey is wiped and people "disappear" without
 * leaving, two leave at once while someone else sets it—, the every-minute sweep finds it
 * in Postgres and removes it.
 */
import { and, asc, clearVoiceStatuses, gt, isNotNull, schema } from '@klang/db';
import { GatewayEvent, type VoiceChannelStatusUpdatePayload } from '@klang/protocol';
import { VOICE_KEYS, generate, type VoiceState } from '@klang/shared';
import { Valkey } from 'iovalkey';

import { db } from './db.js';
import { env } from './env.js';
import { publishToGuild } from './gateway.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/** How often it sweeps. What slips past the notice is seen this much extra at most. */
const EVERY_MS = 60_000;
const LOCK = 'voice-status:sweep:lock';
/** Channels with a status checked per batch; any extra, in the next batch. */
const BATCH = 500;
const BATCHES_PER_PASS = 20;
/**
 * How long a gateway notice's lock lasts: the notice reaches every API and the first one
 * to take it handles it. It's left to expire (not released): repeating the delete does
 * nothing, but this way a notice doesn't emit the same event twice.
 */
const NOTICE_LOCK_MS = 5_000;

/** Tells whoever sees the channel how its status ended up. */
export async function announceVoiceStatus(
  guildId: bigint,
  channelId: bigint,
  status: string | null,
): Promise<void> {
  const data: VoiceChannelStatusUpdatePayload = {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
    status,
  };
  await publishToGuild(guildId, GatewayEvent.VOICE_CHANNEL_STATUS_UPDATE, data);
}

function channelOf(raw: string): string | null {
  try {
    return (JSON.parse(raw) as VoiceState).channelId;
  } catch {
    return null;
  }
}

/**
 * Someone left a voice channel because of something the API did: if nobody's left, its
 * status goes with the call. Like the gateway, it only goes to Postgres if the channel had
 * one (the `VOICE_KEYS.withStatus` set), and `SREM` makes only one remove it.
 */
export async function onChannelLeave(guildId: string, channelId: string): Promise<void> {
  if (await peopleRemain(guildId, channelId)) return;
  if ((await valkey.srem(VOICE_KEYS.withStatus, channelId)) === 0) return;
  await removeStatus(channelId);
}

async function peopleRemain(guildId: string, channelId: string): Promise<boolean> {
  return (await valkey.hvals(VOICE_KEYS.guild(guildId))).some(
    (raw) => channelOf(raw) === channelId,
  );
}

/** Deletes it in Postgres (if it had one) and tells whoever sees the channel. */
async function removeStatus(channelId: string): Promise<void> {
  for (const removed of await clearVoiceStatuses(db, [BigInt(channelId)])) {
    await announceVoiceStatus(removed.guildId, removed.channelId, null);
  }
}

/**
 * The gateway saw the last one leave a channel with a status (`VOICE_KEYS.vaciar`): a
 * single API handles it, the one that takes the lock. Before deleting, who's there is
 * checked again, in case someone joined meanwhile: then the status stays (and the sweep
 * records it in the set again). Returns whether this API removed it.
 */
export async function onGatewayEmptied(notice: unknown): Promise<boolean> {
  if (typeof notice !== 'object' || notice === null) return false;
  const { guildId, channelId } = notice as { guildId?: unknown; channelId?: unknown };
  if (typeof guildId !== 'string' || typeof channelId !== 'string') return false;
  if (!/^\d{1,20}$/.test(guildId) || !/^\d{1,20}$/.test(channelId)) return false;

  const lock = await valkey.set(`voice-status:empty:${channelId}`, '1', 'PX', NOTICE_LOCK_MS, 'NX');
  if (lock !== 'OK') return false;
  if (await peopleRemain(guildId, channelId)) return false;
  await removeStatus(channelId);
  return true;
}

let listener: Valkey | null = null;

/**
 * Listens to the gateway's notices. A separate connection, like the `access:invalidate`
 * one (access-cache.ts): a subscribed connection can't do anything else.
 */
export function subscribeToEmptyChannels(): void {
  if (listener) return;
  listener = new Valkey(env.VALKEY_URL);
  listener.on('message', (channel: string, raw: string) => {
    if (channel !== VOICE_KEYS.emptied) return;
    let notice: unknown;
    try {
      notice = JSON.parse(raw);
    } catch {
      return;
    }
    onGatewayEmptied(notice).catch((error: unknown) => {
      // Whatever is left undeleted, the sweep removes it.
      logger.error({ err: error }, 'could not remove the status of an empty voice channel');
    });
  });
  listener.subscribe(VOICE_KEYS.emptied).catch((error: unknown) => {
    logger.error({ err: error }, 'voice status: cannot listen to the empty channels');
  });
}

/**
 * The sweep: the channels with a status (by the partial index `channels_voice_status_idx`,
 * cursor by cursor), and for each server, who's in voice (one Valkey read per server). The
 * empty ones lose the status; the ones with people are recorded in the set again, in case
 * Valkey was wiped and the gateway wouldn't know they have one. Returns how many it
 * removed.
 */
export async function sweepVoiceStatuses(): Promise<number> {
  const c = schema.channels;
  let cursor = 0n;
  let removedCount = 0;
  for (let batch = 0; batch < BATCHES_PER_PASS; batch++) {
    const rows = await db
      .select({ id: c.id, guildId: c.guildId })
      .from(c)
      .where(and(isNotNull(c.voiceStatus), gt(c.id, cursor)))
      .orderBy(asc(c.id))
      .limit(BATCH);
    if (rows.length === 0) break;
    cursor = rows.at(-1)?.id ?? cursor;

    const guilds = [...new Set(rows.map((row) => row.guildId.toString()))];
    const pipeline = valkey.pipeline();
    for (const guildId of guilds) pipeline.hvals(VOICE_KEYS.guild(guildId));
    const results = (await pipeline.exec()) ?? [];
    const withPeople = new Set<string>();
    for (const [, values] of results) {
      if (!Array.isArray(values)) continue;
      for (const raw of values) {
        const channel = channelOf(raw as string);
        if (channel !== null) withPeople.add(channel);
      }
    }

    const empty = rows.filter((row) => !withPeople.has(row.id.toString()));
    const occupied = rows.filter((row) => withPeople.has(row.id.toString()));
    if (occupied.length > 0) {
      const ids = occupied.map((row) => row.id.toString());
      await valkey.sadd(VOICE_KEYS.withStatus, ...ids);
    }
    if (empty.length > 0) {
      const ids = empty.map((row) => row.id.toString());
      await valkey.srem(VOICE_KEYS.withStatus, ...ids);
      for (const removed of await clearVoiceStatuses(
        db,
        empty.map((row) => row.id),
      )) {
        await announceVoiceStatus(removed.guildId, removed.channelId, null);
        removedCount++;
      }
    }
    if (rows.length < BATCH) break;
  }
  return removedCount;
}

/** Every minute, in a single API instance (the one that takes the lock). */
export function scheduleVoiceStatusSweep(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 5_000, 'NX');
    if (taken !== 'OK') return;
    const removed = await sweepVoiceStatuses();
    if (removed > 0) logger.info({ removed }, 'voice statuses of empty channels removed');
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to sweep the voice statuses');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}

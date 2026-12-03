/**
 * What's only known by looking (docs/02, stats): who's in voice, how many people
 * are online and what they're playing. It's looked at every so often and each look adds
 * how long it lasts.
 *
 * Each sample is taken by **a single** API instance: the first one that takes that
 * minute's (or those ten minutes') mark in Valkey. With several APIs nothing is counted
 * twice, and if one stops, the next one to come by takes the turn.
 */
import { and, desc, eq, gt, schema } from '@klang/db';
import {
  ONLINE_TRACKING_VIEWED_DAYS,
  ONLINE_SAMPLE_MINUTES,
  VOICE_SAMPLE_SECONDS,
  STAT_SERIES,
  activitySchema,
  presenceKey,
  type VoiceState,
} from '@klang/shared';

import { db } from '../db.js';
import { valkey } from '../valkey.js';

import { inBothBuckets, onlyServers, addInPipeline, type BucketAdd } from './count.js';
import { dayField } from './keys.js';

/** At most, this many voice hashes per sample (each one is a server with people in voice). */
const VOICE_SERVERS_CAP = 50_000;
/** The servers measured online in each sample, and the members checked of each one. */
const ONLINE_SERVERS_CAP = 2000;
const MEMBERS_CAP = 5000;

/**
 * Takes a sample's turn; `false` if another instance has already done it. A 0.0.21 API running
 * while 0.0.22 deploys takes it by this same name first, so a slot is never sampled twice.
 */
async function takeTurn(
  name: 'voice' | 'online',
  slot: number,
  ttlSeconds: number,
): Promise<boolean> {
  return (
    (await valkey.set(`stats:sample:${name}:${String(slot)}`, '1', 'EX', ttlSeconds, 'NX')) === 'OK'
  );
}

function parseState(raw: unknown): VoiceState | null {
  if (typeof raw !== 'string') return null;
  try {
    const state = JSON.parse(raw) as Partial<VoiceState>;
    if (typeof state.guildId !== 'string' || typeof state.channelId !== 'string') return null;
    if (typeof state.userId !== 'string') return null;
    if (!/^\d+$/.test(state.guildId + state.channelId + state.userId)) return null;
    return state as VoiceState;
  } catch {
    return null;
  }
}

/** What a server's voice sample adds: seconds per user and channel, and the peaks. */
export function voiceSums(states: readonly VoiceState[]): BucketAdd[] {
  const sums: BucketAdd[] = [];
  const byChannel = new Map<string, number>();
  for (const state of states) {
    sums.push(
      ...inBothBuckets(
        STAT_SERIES.voiceSeconds,
        BigInt(state.channelId),
        BigInt(state.userId),
        VOICE_SAMPLE_SECONDS,
      ),
    );
    byChannel.set(state.channelId, (byChannel.get(state.channelId) ?? 0) + 1);
  }
  if (states.length > 0)
    sums.push(...inBothBuckets(STAT_SERIES.voicePeak, 0n, 0n, states.length, 'M'));
  for (const [channel, people] of byChannel) {
    sums.push(...inBothBuckets(STAT_SERIES.voicePeak, BigInt(channel), 0n, people, 'M'));
  }
  return sums;
}

/**
 * Who's in voice now: the `voice:guild:*` hashes the gateway and the API already maintain
 * (docs/01). It costs a `SCAN` proportional to the servers with people in voice. Returns
 * how many servers it counted (0 if another instance already did this minute).
 */
export async function sampleVoice(ms = Date.now()): Promise<number> {
  if (!(await takeTurn('voice', Math.floor(ms / 60_000), 180))) return 0;

  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await valkey.scan(cursor, 'MATCH', 'voice:guild:*', 'COUNT', 1000);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== '0' && keys.length < VOICE_SERVERS_CAP);
  if (keys.length === 0) return 0;

  const read = valkey.pipeline();
  for (const key of keys) read.hvals(key);
  const values = (await read.exec()) ?? [];

  const byServer = new Map<string, VoiceState[]>();
  for (const [, list] of values) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const state = parseState(raw);
      if (!state) continue;
      const ofServer = byServer.get(state.guildId) ?? [];
      ofServer.push(state);
      byServer.set(state.guildId, ofServer);
    }
  }

  // DM and group calls use the same hashes: out.
  const servers = await onlyServers([...byServer.keys()].map((id) => BigInt(id)));
  const write = valkey.pipeline();
  let counted = 0;
  for (const [guildId, states] of byServer) {
    if (!servers.has(guildId)) continue;
    addInPipeline(write, BigInt(guildId), ms, voiceSums(states));
    counted += 1;
  }
  if (counted > 0) await write.exec();
  return counted;
}

interface Member {
  readonly userId: bigint;
  /** Whether their games can count: "Show what you’ve played" and "Show me in server insights". */
  readonly gamesCount: boolean;
}

/** What a server's presence sample adds: the online peak and the minutes per game. */
export function onlineSums(
  members: readonly Member[],
  presences: readonly (readonly (string | null)[])[],
): BucketAdd[] {
  let online = 0;
  const byGame = new Map<string, number>();
  members.forEach((member, index) => {
    const [status, activity] = presences[index] ?? [];
    // Invisible is offline for everyone (gateway/presence.ts).
    if (typeof status !== 'string' || status === 'invisible' || status === 'offline') return;
    online += 1;
    if (!member.gamesCount || typeof activity !== 'string') return;
    try {
      const game = activitySchema.safeParse(JSON.parse(activity));
      // Only the catalog's: a custom name belongs to whoever writes it.
      if (game.success && game.data.gameId !== null) {
        byGame.set(game.data.gameId, (byGame.get(game.data.gameId) ?? 0) + 1);
      }
    } catch {
      // An unreadable activity doesn't count.
    }
  });

  const sums: BucketAdd[] = [];
  if (online > 0) sums.push(...inBothBuckets(STAT_SERIES.onlinePeak, 0n, 0n, online, 'M'));
  for (const [game, playing] of byGame) {
    sums.push({
      bucket: 'd',
      field: dayField(STAT_SERIES.gameMinutes, BigInt(game), 0n),
      value: playing * ONLINE_SAMPLE_MINUTES,
      mode: '+',
    });
  }
  return sums;
}

/**
 * How many people are online and what they're playing, every ten minutes, in the servers
 * whose statistics someone looked at recently (the others don't pay for this read).
 * Returns how many servers it measured.
 */
export async function sampleOnline(ms = Date.now()): Promise<number> {
  const slot = Math.floor(ms / (ONLINE_SAMPLE_MINUTES * 60_000));
  if (!(await takeTurn('online', slot, ONLINE_SAMPLE_MINUTES * 60 * 2))) return 0;

  const since = new Date(ms - ONLINE_TRACKING_VIEWED_DAYS * 86_400_000);
  const viewed = await db
    .select({ guildId: schema.statsGuilds.guildId })
    .from(schema.statsGuilds)
    .where(gt(schema.statsGuilds.lastViewedAt, since))
    .orderBy(desc(schema.statsGuilds.lastViewedAt))
    .limit(ONLINE_SERVERS_CAP);

  for (const { guildId } of viewed) {
    const members = await db
      .select({
        userId: schema.guildMembers.userId,
        recentGames: schema.userSettings.showRecentGames,
        inStats: schema.userSettings.showInServerStats,
      })
      .from(schema.guildMembers)
      .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.guildMembers.userId))
      .where(and(eq(schema.guildMembers.guildId, guildId)))
      .limit(MEMBERS_CAP);
    if (members.length === 0) continue;

    const read = valkey.pipeline();
    for (const { userId } of members) {
      read.hmget(presenceKey(userId.toString()), 'status', 'activity');
    }
    const presences = ((await read.exec()) ?? []).map(
      ([, values]) => (Array.isArray(values) ? values : []) as (string | null)[],
    );

    const sums = onlineSums(
      members.map((m) => ({
        userId: m.userId,
        // Without a settings row, the defaults: both on.
        gamesCount: (m.recentGames ?? true) && (m.inStats ?? true),
      })),
      presences,
    );
    if (sums.length === 0) continue;
    const write = valkey.pipeline();
    addInPipeline(write, guildId, ms, sums);
    await write.exec();
  }
  return viewed.length;
}

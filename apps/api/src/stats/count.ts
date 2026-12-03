/**
 * Counting what happens in a server for its statistics (docs/02, stats).
 *
 * It goes **after** what it counts (the message is already in Postgres and its event has
 * already gone out) and **without waiting for it**: the caller waits for nothing, and if
 * Valkey fails it's logged and the app goes on. It's a single round trip to Valkey (a
 * script) that adds to the day's bucket and the hour's and marks both as dirty; the flush
 * moves them to Postgres every minute.
 *
 * Only servers: a DM or a group is never counted. A guild's type doesn't change, so it's
 * remembered in memory.
 */
import { eq, inArray, schema } from '@klang/db';
import { STAT_SERIES } from '@klang/shared';

import { db } from '../db.js';
import { logger } from '../logger.js';
import { valkey } from '../valkey.js';

import { DIRTY_KEY, HOUR_TTL_S, DAY_TTL_S, hourField, dayField, hourKey, dayKey } from './keys.js';

/**
 * KEYS: the day hash, the hour hash and the dirty set. ARGV: each hash's lifetime and, four
 * at a time, the bucket (`d` or `h`), the field, the value and the mode (`+` adds; `M`
 * keeps the greater, for peaks).
 */
const ADD_SCRIPT = `
local day, hour = false, false
for i = 3, #ARGV, 4 do
  local k = KEYS[2]
  if ARGV[i] == 'd' then k = KEYS[1]; day = true else hour = true end
  local field, value = ARGV[i + 1], tonumber(ARGV[i + 2])
  if ARGV[i + 3] == 'M' then
    local current = tonumber(redis.call('HGET', k, field) or '0')
    if value > current then redis.call('HSET', k, field, value) end
  else
    redis.call('HINCRBY', k, field, value)
  end
end
if day then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  redis.call('SADD', KEYS[3], KEYS[1])
end
if hour then
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  redis.call('SADD', KEYS[3], KEYS[2])
end
return 1
`;

/**
 * The script's command, defined once: it travels as `EVALSHA` (the script is loaded only
 * the first time). iovalkey can't type it, so its shape is stated here.
 */
interface WithAddStats {
  addStats(day: string, hour: string, dirty: string, ...args: (string | number)[]): unknown;
}
valkey.defineCommand('addStats', { numberOfKeys: 3, lua: ADD_SCRIPT });

export interface BucketAdd {
  /** In the day's bucket (with a user) or in the hour's (without one). */
  readonly bucket: 'd' | 'h';
  readonly field: string;
  readonly value: number;
  /** `+` adds; `M` keeps the greater. */
  readonly mode: '+' | 'M';
}

/** Adds to (or raises the maximum of) several fields of a server's buckets at the given instant. */
export async function addToBuckets(
  guildId: bigint,
  ms: number,
  sums: readonly BucketAdd[],
): Promise<void> {
  if (sums.length === 0) return;
  const args: (string | number)[] = [DAY_TTL_S, HOUR_TTL_S];
  for (const sum of sums) args.push(sum.bucket, sum.field, sum.value, sum.mode);
  await (valkey as unknown as WithAddStats).addStats(
    dayKey(guildId, ms),
    hourKey(guildId, ms),
    DIRTY_KEY,
    ...args,
  );
}

/** The same, in a pipeline that's about to go out (the sampling groups many servers). */
export function addInPipeline(
  pipeline: ReturnType<typeof valkey.pipeline>,
  guildId: bigint,
  ms: number,
  sums: readonly BucketAdd[],
): void {
  if (sums.length === 0) return;
  const args: (string | number)[] = [DAY_TTL_S, HOUR_TTL_S];
  for (const sum of sums) args.push(sum.bucket, sum.field, sum.value, sum.mode);
  (pipeline as unknown as WithAddStats).addStats(
    dayKey(guildId, ms),
    hourKey(guildId, ms),
    DIRTY_KEY,
    ...args,
  );
}

/** A series in both buckets: the day's with channel and user, the hour's with the channel. */
export function inBothBuckets(
  series: number,
  target: bigint,
  user: bigint,
  value: number,
  mode: '+' | 'M' = '+',
): BucketAdd[] {
  return [
    { bucket: 'd', field: dayField(series, target, user), value, mode },
    { bucket: 'h', field: hourField(series, target), value, mode },
  ];
}

const TYPES_CAP = 50_000;
const isServerCache = new Map<string, boolean>();

/** Whether a guild is a server (and not a DM or a group). It's remembered: it never changes. */
export async function isServer(guildId: bigint): Promise<boolean> {
  const key = guildId.toString();
  const known = isServerCache.get(key);
  if (known !== undefined) return known;
  const [row] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  // One that doesn't exist isn't remembered: it may be a server being created.
  if (!row) return false;
  if (isServerCache.size >= TYPES_CAP) isServerCache.clear();
  isServerCache.set(key, row.type === 'server');
  return row.type === 'server';
}

/** Remembers the type of several at once (the voice sampling) and returns the ones that are servers. */
export async function onlyServers(guildIds: readonly bigint[]): Promise<Set<string>> {
  const servers = new Set<string>();
  const toCheck: bigint[] = [];
  for (const id of guildIds) {
    const known = isServerCache.get(id.toString());
    if (known === undefined) toCheck.push(id);
    else if (known) servers.add(id.toString());
  }
  for (let i = 0; i < toCheck.length; i += 500) {
    const batch = toCheck.slice(i, i + 500);
    const rows = await db
      .select({ id: schema.guilds.id, type: schema.guilds.type })
      .from(schema.guilds)
      .where(inArray(schema.guilds.id, batch))
      .limit(batch.length);
    for (const row of rows) {
      if (isServerCache.size >= TYPES_CAP) isServerCache.clear();
      isServerCache.set(row.id.toString(), row.type === 'server');
      if (row.type === 'server') servers.add(row.id.toString());
    }
  }
  return servers;
}

/** Counts in the background: it never brings down the request that triggers it. */
function inBackground(guildId: bigint, what: string, sums: () => BucketAdd[]): void {
  void (async () => {
    if (!(await isServer(guildId))) return;
    await addToBuckets(guildId, Date.now(), sums());
  })().catch((error: unknown) => {
    logger.warn({ err: error, guildId: guildId.toString(), what }, 'stats: not counted');
  });
}

export function countMessage(input: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly authorId: bigint;
  readonly hasAttachments: boolean;
}): void {
  const { guildId, channelId, authorId } = input;
  inBackground(guildId, 'message', () => [
    ...inBothBuckets(STAT_SERIES.messages, channelId, authorId, 1),
    ...(input.hasAttachments
      ? inBothBuckets(STAT_SERIES.messagesWithAttachments, channelId, authorId, 1)
      : []),
  ]);
}

export function countReaction(guildId: bigint, channelId: bigint, userId: bigint): void {
  inBackground(guildId, 'reaction', () =>
    inBothBuckets(STAT_SERIES.reactions, channelId, userId, 1),
  );
}

/** Someone joined; with the invite, if they came with one (for "who invites the most"). */
export function countJoin(
  guildId: bigint,
  invite?: { readonly inviterId: bigint | null; readonly channelId: bigint },
): void {
  inBackground(guildId, 'join', () => [
    ...inBothBuckets(STAT_SERIES.joins, 0n, 0n, 1),
    ...(invite
      ? inBothBuckets(STAT_SERIES.inviteUses, invite.channelId, invite.inviterId ?? 0n, 1)
      : []),
  ]);
}

export function countLeave(guildId: bigint): void {
  inBackground(guildId, 'leave', () => inBothBuckets(STAT_SERIES.leaves, 0n, 0n, 1));
}

export function countKick(guildId: bigint, moderatorId: bigint): void {
  inBackground(guildId, 'kick', () => inBothBuckets(STAT_SERIES.kicks, 0n, moderatorId, 1));
}

export function countBan(guildId: bigint, moderatorId: bigint): void {
  inBackground(guildId, 'ban', () => inBothBuckets(STAT_SERIES.bans, 0n, moderatorId, 1));
}

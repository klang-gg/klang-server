/**
 * A statistics query end to end (docs/02, queries): which channels the asker sees, the
 * one-minute cache in Valkey and computing what's missing.
 *
 * The cache goes by widget and not by panel: two panels with the same widget, or two admins
 * opening the same one, share the computation. The key carries what changes the result: the
 * widget without its id, the range, whether it compares, the time zone, the channels the
 * viewer sees and the day.
 */
import { createHash } from 'node:crypto';

import { serverFor } from '@klang/db';
import {
  ErrorCode,
  Permission,
  utcDay,
  has,
  type StatsQuery,
  type StatsResponse,
  type PeriodResult,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { valkey } from '../valkey.js';

import { lastFlushMark } from './jobs.js';
import { computeWidget, type QueryContext } from './queries.js';

/** How long a result is kept. The buckets are flushed every minute: more adds nothing. */
const CACHE_SECONDS = 60;
/** Widgets computed at once (each one is one or two Postgres queries). */
const CONCURRENCY = 4;

/** Cached as JSON in Valkey (`stats:q:v1:*`): its field names are stored (see the notes). */
interface Cached {
  readonly en: string;
  readonly r: PeriodResult;
}

/** Whether Postgres (and Node) know the time zone: one that doesn't exist would be a 500 in the query. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The channels someone sees in a server, or `null` if they see everything (owner or `ADMINISTRATOR`). */
async function channelsOf(
  guildId: bigint,
  userId: bigint,
  permissions: bigint,
): Promise<readonly bigint[] | null> {
  if (has(permissions, Permission.ADMINISTRATOR)) return null;
  // The same view they get through the gateway (docs/03): the channels they see.
  const view = await serverFor(db, guildId, userId);
  if (!view) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return view.channels.map((channel) => BigInt(channel.id));
}

function fingerprint(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64url');
}

export async function runStatsQuery(
  guildId: bigint,
  userId: bigint,
  permissions: bigint,
  query: StatsQuery,
): Promise<StatsResponse> {
  if (!isValidTimeZone(query.tz)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { tz: 'Unknown time zone.' });
  }
  const channels = await channelsOf(guildId, userId, permissions);
  const ctx: QueryContext = {
    guildId,
    today: utcDay(Date.now()),
    tz: query.tz,
    channels,
    compare: query.compare,
  };
  // Part of the cache key (`'todo'` included): changing it only invalidates the cache.
  const view = channels === null ? 'todo' : fingerprint([...channels].map(String).sort());
  // The last flush goes into the key: as soon as there's new data in Postgres, what's stored
  // is no longer valid (and "Update now" brings it), without waiting for the cache minute.
  const flush = await lastFlushMark();

  const keys = query.widgets.map((widget) => {
    const { id: _id, ...whatCounts } = widget;
    return `stats:q:v1:${guildId.toString()}:${fingerprint({
      w: whatCounts,
      r: query.range,
      c: query.compare,
      tz: query.tz,
      v: view,
      d: ctx.today,
      u: flush,
    })}`;
  });
  const stored = keys.length > 0 ? await valkey.mget(...keys) : [];

  const results: Record<string, PeriodResult> = {};
  let oldest = Date.now();
  const pending: number[] = [];
  query.widgets.forEach((widget, i) => {
    const text = stored[i];
    if (typeof text === 'string') {
      try {
        const parsed = JSON.parse(text) as Cached;
        results[widget.id] = parsed.r;
        oldest = Math.min(oldest, Date.parse(parsed.en));
        return;
      } catch {
        // Unreadable: it's computed again.
      }
    }
    pending.push(i);
  });

  const now = new Date().toISOString();
  const write = valkey.pipeline();
  for (let i = 0; i < pending.length; i += CONCURRENCY) {
    const batch = pending.slice(i, i + CONCURRENCY);
    const computed = await Promise.all(
      batch.map((index) => {
        const widget = query.widgets[index];
        if (!widget) return Promise.resolve(null);
        return computeWidget(widget, query.range, ctx);
      }),
    );
    batch.forEach((index, j) => {
      const widget = query.widgets[index];
      const result = computed[j];
      const key = keys[index];
      if (!widget || !result || !key) return;
      results[widget.id] = result;
      write.set(key, JSON.stringify({ en: now, r: result } satisfies Cached), 'EX', CACHE_SECONDS);
    });
  }
  if (pending.length > 0) await write.exec();

  return { generatedAt: new Date(oldest).toISOString(), results };
}

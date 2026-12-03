/**
 * Whether a platform decision is in force (phase 6; 0.0.22): what `requireSession` and the
 * access checks look at on every request. Separate from platform.ts so the session doesn't drag
 * along all the reports stuff.
 *
 * **The account state** (docs/02, limiting features): one Valkey key per person,
 * `account:state:{userId}`, with whether a ban or a suspension keeps them out and until when,
 * and their feature limits. `requireSession` reads it once per request (the read it already
 * did for the sanction), and the limited routes look at what the request already has: no extra
 * round trip. It replaced `sanction:{userId}` (`'1'`/`'0'`) in 0.0.22; nothing reads that key
 * since, and the ones left expired within five minutes (`CACHE_SECONDS`).
 */
import { and, desc, eq, gt, inArray, isNull, or, schema } from '@klang/db';
import { ErrorCode, preventsAccess, type FeatureLimit, type FeatureLimitKind } from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { valkey } from './valkey.js';

const CACHE_SECONDS = 300;
export const accountStateKey = (userId: bigint) => `account:state:${userId.toString()}`;
export const SUSPENDED_GUILDS = 'guilds:suspended';

export type SanctionRow = typeof schema.platformSanctions.$inferSelect;

/** What `requireSession` knows of an account's decisions on every request. */
export interface AccountState {
  /** A ban or an unexpired suspension keeps them out. */
  readonly blocked: boolean;
  /** Until when (ISO), or `null`: a ban, or not blocked. */
  readonly blockedUntil: string | null;
  /** Their feature limits in force, from the cache: `until` is looked at when read. */
  readonly limits: readonly FeatureLimit[];
}

/**
 * A person's decisions in force, by type **in the query** (docs/02, the fix of the window): a
 * ban, a suspension or a feature limit not revoked and not expired, and the unacknowledged
 * warnings. Before, the 50 latest unrevoked rows were read and the one that kept them out looked
 * for among them; warnings and removals are never revoked, so with more than 50 an old ban
 * fell out of the window. By `platform_sanctions_user_id_idx`.
 */
export async function liveDecisions(userId: bigint, now = new Date()): Promise<SanctionRow[]> {
  return db
    .select()
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.userId, userId),
        isNull(schema.platformSanctions.revokedAt),
        or(
          eq(schema.platformSanctions.type, 'ban'),
          and(
            inArray(schema.platformSanctions.type, ['suspension', 'feature_limit']),
            gt(schema.platformSanctions.expiresAt, now),
          ),
          and(
            eq(schema.platformSanctions.type, 'warning'),
            isNull(schema.platformSanctions.acknowledgedAt),
          ),
        ),
      ),
    )
    .orderBy(desc(schema.platformSanctions.id))
    .limit(50);
}

/** The feature limits in force among some live decisions: one per kind, the longest. */
export function limitsOf(rows: readonly SanctionRow[], now = Date.now()): FeatureLimit[] {
  const byKind = new Map<FeatureLimitKind, FeatureLimit>();
  for (const row of rows) {
    if (row.type !== 'feature_limit' || row.revokedAt !== null || row.expiresAt === null) continue;
    if (row.expiresAt.getTime() <= now) continue;
    for (const kind of row.limits ?? []) {
      const current = byKind.get(kind);
      if (current && Date.parse(current.until) >= row.expiresAt.getTime()) continue;
      byKind.set(kind, {
        kind,
        until: row.expiresAt.toISOString(),
        decision: row.id.toString(),
      });
    }
  }
  return [...byKind.values()];
}

/** The sanction that keeps them from using the app now, if there is one (the most recent). */
export async function activeSanction(userId: bigint): Promise<SanctionRow | null> {
  return (await liveDecisions(userId)).find((row) => preventsAccess(row)) ?? null;
}

function stateOf(rows: readonly SanctionRow[]): AccountState {
  const blocking = rows.find((row) => preventsAccess(row));
  return {
    blocked: blocking !== undefined,
    blockedUntil:
      blocking?.type === 'suspension' ? (blocking.expiresAt?.toISOString() ?? null) : null,
    limits: limitsOf(rows),
  };
}

function readState(raw: string): AccountState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AccountState>;
    if (typeof parsed.blocked !== 'boolean' || !Array.isArray(parsed.limits)) return null;
    return {
      blocked: parsed.blocked,
      blockedUntil: typeof parsed.blockedUntil === 'string' ? parsed.blockedUntil : null,
      limits: parsed.limits,
    };
  } catch {
    return null;
  }
}

/**
 * The account state, from Valkey (5 minutes) or, if it isn't there, from Postgres in one query.
 * Expiry is looked at on reading (`isBlocked`, `limitOf`): no job removes anything.
 */
export async function accountState(userId: bigint): Promise<AccountState> {
  const cached = await valkey.get(accountStateKey(userId));
  const parsed = cached === null ? null : readState(cached);
  if (parsed) return parsed;
  const state = stateOf(await liveDecisions(userId));
  await valkey.set(accountStateKey(userId), JSON.stringify(state), 'EX', CACHE_SECONDS);
  return state;
}

/** Whether the state keeps them out right now. */
export function isBlocked(state: AccountState, now = Date.now()): boolean {
  return state.blocked && (state.blockedUntil === null || Date.parse(state.blockedUntil) > now);
}

/** The limit in force on one thing, or null. */
export function limitOf(
  state: Pick<AccountState, 'limits'>,
  kind: FeatureLimitKind,
  now = Date.now(),
): FeatureLimit | null {
  return state.limits.find((l) => l.kind === kind && Date.parse(l.until) > now) ?? null;
}

/**
 * 403 `FEATURE_LIMITED` (docs/02, limiting features) if a decision limits that on the account,
 * with `{ limit, until, decision }` for the web to explain it and link the notice.
 */
export function assertNotLimited(
  state: Pick<AccountState, 'limits'>,
  kind: FeatureLimitKind,
): void {
  const limit = limitOf(state, kind);
  if (limit === null) return;
  throw new ApiError(ErrorCode.FEATURE_LIMITED, 403, {
    limit: limit.kind,
    until: limit.until,
    decision: limit.decision,
  });
}

/** Deciding or revoking: the next request reads Postgres again. */
export async function forgetAccountState(userId: bigint): Promise<void> {
  await valkey.del(accountStateKey(userId));
}

/**
 * Whether someone has a sanction that keeps them from using the app. It's on every
 * request's path: through the account state's cache.
 */
export async function isSanctioned(userId: bigint): Promise<boolean> {
  return isBlocked(await accountState(userId));
}

/** Whether a server is suspended (a Valkey set, rebuilt on startup). */
export async function isGuildSuspended(guildId: bigint): Promise<boolean> {
  return (await valkey.sismember(SUSPENDED_GUILDS, guildId.toString())) === 1;
}

/** On startup: the suspended servers set comes from Postgres (Valkey can be wiped). */
export async function loadSuspendedGuilds(): Promise<void> {
  const rows = await db
    .select({ guildId: schema.platformSanctions.guildId })
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.type, 'guild_suspension'),
        isNull(schema.platformSanctions.revokedAt),
      ),
    )
    .limit(10_000);
  const ids = rows.flatMap((row) => (row.guildId === null ? [] : [row.guildId.toString()]));
  await valkey.del(SUSPENDED_GUILDS);
  if (ids.length > 0) await valkey.sadd(SUSPENDED_GUILDS, ...ids);
}

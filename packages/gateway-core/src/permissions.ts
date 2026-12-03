/**
 * Permissions in the gateway, cached.
 *
 * Phase 4's acceptance criterion says that whoever lacks `VIEW_CHANNEL` gets **no** event
 * from that channel. The filter goes here, at fanout time, and not in the client: a private
 * channel whose content reaches the browser and is hidden with CSS is not a private
 * channel.
 *
 * Resolving permissions is three Postgres queries. The fanout happens thousands of times a
 * second, so it's cached for 300 s (docs/04) and invalidated by event. When in doubt,
 * invalidate: recomputing costs microseconds and serving stale permissions is a leak.
 *
 * One cache per process (`createPermissionCache`): the people's gateway and the bots' one
 * (docs/12, 12.3) each keep theirs, in their own memory, and both listen to the same notice.
 */
import { resolveForManyWithValidity, resolvePermissions, type Database } from '@klang/db';
import { Permission, has, permissionsValidUntil } from '@klang/shared';

import type { CoreLogger, Subscriber } from './types.js';

/** The same TTL as the Valkey cache in docs/04. */
export const PERMISSIONS_TTL_MS = 300_000;

/**
 * The channel the API uses to say something has changed (`invalidatePermissions`,
 * apps/api/src/gateway.ts): `{ guildId, userId? }`. The APIs' own cache listens to another one,
 * `access:invalidate` (apps/api/src/access-cache.ts), which no gateway reads.
 */
export const PERMISSIONS_INVALIDATION_CHANNEL = 'perms:invalidate';

interface Entry {
  readonly permissions: bigint;
  readonly expires: number;
}

/**
 * Called after emptying the cache, with the server and, if the change only affects one
 * person —they've been given or had a role removed—, with them. It's what triggers rebuilding
 * the server view for whoever is connected.
 */
export type InvalidationListener = (guildId: string, userId: string | null) => void;

export interface PermissionCache {
  /**
   * Someone's permissions in a channel, from the cache or from Postgres.
   *
   * Returns 0 if they can't be resolved —the guild doesn't exist, or it lacks `@everyone`—
   * instead of letting it through: when it's our failure, the safe thing is to show nothing.
   */
  readonly permissionsIn: (userId: bigint, guildId: bigint, channelId: bigint) => Promise<bigint>;
  /**
   * Who in a list sees a channel: what the fanout does with every event.
   *
   * Almost always everything comes from the cache. What doesn't (right after an
   * invalidation, or someone who just connected) is resolved **at once** for everyone with
   * `resolveForMany`: four queries in two round trips, whether it's two people or five
   * hundred.
   */
  readonly whoCanView: (
    userIds: readonly bigint[],
    guildId: bigint,
    channelId: bigint,
  ) => Promise<Map<bigint, boolean>>;
  readonly canView: (userId: bigint, guildId: bigint, channelId: bigint) => Promise<boolean>;
  /**
   * Someone's permissions in the server, without a channel (the management ones:
   * `VIEW_GUILD_INSIGHTS`). In the same cache, with channel 0, which is no channel's id: it's
   * dropped with the rest of the server on invalidation.
   */
  readonly serverPermissions: (userId: bigint, guildId: bigint) => Promise<bigint>;
  /**
   * Whether someone manages a server (`MANAGE_GUILD`): the raid alert notice
   * (`GUILD_RAID_ALERT`, docs/02, raid protection), since they're the one who can resume.
   */
  readonly managesServer: (userId: bigint, guildId: bigint) => Promise<boolean>;
  /** Whether someone sees a server's stats (docs/04): the notices of its shared dashboards. */
  readonly canViewStats: (userId: bigint, guildId: bigint) => Promise<boolean>;
  /** Drops everything cached for a server. */
  readonly invalidateGuild: (guildId: string) => void;
  /**
   * Applies one notice from `perms:invalidate` as it arrived: empties what it says and
   * returns who it was about. An unreadable one empties everything and returns null.
   */
  readonly receiveInvalidation: (raw: string) => { guildId: string; userId: string | null } | null;
  /**
   * Listens to the API's invalidations.
   *
   * Each gateway instance has its own in-memory cache, so the notice goes through Valkey:
   * without this, changing a permission would only take effect on the instance where the
   * change was made, and the others would keep fanning out for up to five minutes.
   */
  readonly listen: (subscriber: Subscriber, onChange: InvalidationListener) => Promise<void>;
  /** Leaves the cache as freshly started. */
  readonly clear: () => void;
  /** How many entries there are. For the tests. */
  readonly size: () => number;
}

export interface PermissionCacheOptions {
  readonly db: Database;
  readonly logger: CoreLogger;
  /** By default, `PERMISSIONS_TTL_MS`. */
  readonly ttlMs?: number;
}

function cacheKey(guildId: bigint, channelId: bigint, userId: bigint): string {
  return `${guildId.toString()}:${channelId.toString()}:${userId.toString()}`;
}

export function createPermissionCache(options: PermissionCacheOptions): PermissionCache {
  const { db, logger } = options;
  const ttlMs = options.ttlMs ?? PERMISSIONS_TTL_MS;

  /** By `guildId:channelId:userId`. The key carries the guild so it can be dropped by guild. */
  const cache = new Map<string, Entry>();

  /**
   * Goes up with every invalidation. What was resolved against Postgres while one arrived is
   * not stored: it could carry what was there before the change, and it would stay for five
   * minutes.
   */
  let generation = 0;

  /**
   * `until`: if what's computed stops being valid at a given time (the end of a timeout,
   * docs/04, timeouts), it isn't stored beyond it. Otherwise, after the timeout ended they
   * still couldn't join voice for up to five minutes.
   */
  function store(
    key: string,
    permissions: bigint,
    generationAtStart: number,
    until: number | null = null,
  ): void {
    if (generationAtStart !== generation) return;
    cache.set(key, { permissions, expires: Math.min(Date.now() + ttlMs, until ?? Infinity) });
  }

  async function permissionsIn(
    userId: bigint,
    guildId: bigint,
    channelId: bigint,
  ): Promise<bigint> {
    const key = cacheKey(guildId, channelId, userId);
    const cached = cache.get(key);

    if (cached && cached.expires > Date.now()) return cached.permissions;

    const atStart = generation;
    const resolved = await resolvePermissions(db, { userId, guildId, channelId });
    const permissions = resolved?.permissions ?? 0n;

    store(key, permissions, atStart, resolved ? permissionsValidUntil(resolved.member) : null);
    return permissions;
  }

  // It used to be `resolvePermissions` per person (three round trips each) with a pool of four
  // connections, and the event waited for the last one.
  async function whoCanView(
    userIds: readonly bigint[],
    guildId: bigint,
    channelId: bigint,
  ): Promise<Map<bigint, boolean>> {
    const result = new Map<bigint, boolean>();
    const missing: bigint[] = [];
    const now = Date.now();
    for (const userId of userIds) {
      const cached = cache.get(cacheKey(guildId, channelId, userId));
      if (cached && cached.expires > now) {
        result.set(userId, has(cached.permissions, Permission.VIEW_CHANNEL));
      } else if (!result.has(userId)) {
        missing.push(userId);
      }
    }
    if (missing.length === 0) return result;

    const unique = [...new Set(missing)];
    const atStart = generation;
    const resolved = await resolveForManyWithValidity(db, { guildId, channelId, userIds: unique });
    for (const userId of unique) {
      // Whoever isn't there (the server doesn't exist) stays at 0: when in doubt, nothing.
      const { permissions, validUntil: until } = resolved.get(userId.toString()) ?? {
        permissions: 0n,
        validUntil: null,
      };
      store(cacheKey(guildId, channelId, userId), permissions, atStart, until);
      result.set(userId, has(permissions, Permission.VIEW_CHANNEL));
    }
    return result;
  }

  async function canView(userId: bigint, guildId: bigint, channelId: bigint): Promise<boolean> {
    return has(await permissionsIn(userId, guildId, channelId), Permission.VIEW_CHANNEL);
  }

  async function serverPermissions(userId: bigint, guildId: bigint): Promise<bigint> {
    const key = cacheKey(guildId, 0n, userId);
    const cached = cache.get(key);

    if (cached && cached.expires > Date.now()) return cached.permissions;

    const atStart = generation;
    const resolved = await resolvePermissions(db, { userId, guildId });
    const permissions = resolved?.permissions ?? 0n;

    store(key, permissions, atStart, resolved ? permissionsValidUntil(resolved.member) : null);
    return permissions;
  }

  async function managesServer(userId: bigint, guildId: bigint): Promise<boolean> {
    return has(await serverPermissions(userId, guildId), Permission.MANAGE_GUILD);
  }

  async function canViewStats(userId: bigint, guildId: bigint): Promise<boolean> {
    return has(await serverPermissions(userId, guildId), Permission.VIEW_GUILD_INSIGHTS);
  }

  function invalidateGuild(guildId: string): void {
    generation++;
    const prefix = `${guildId}:`;

    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }

  function clear(): void {
    generation++;
    cache.clear();
  }

  /**
   * An unreadable notice is treated as "invalidate everything": being overcautious here costs
   * a few queries; falling short, a leak.
   */
  function unreadable(raw: string): void {
    clear();
    logger.warn({ raw }, 'unreadable invalidation notice: the whole cache is emptied');
  }

  function receiveInvalidation(raw: string): { guildId: string; userId: string | null } | null {
    try {
      const { guildId, userId } = JSON.parse(raw) as { guildId: string; userId?: string };
      invalidateGuild(guildId);
      return { guildId, userId: userId ?? null };
    } catch {
      unreadable(raw);
      return null;
    }
  }

  async function listen(subscriber: Subscriber, onChange: InvalidationListener): Promise<void> {
    await subscriber.subscribe(PERMISSIONS_INVALIDATION_CHANNEL);

    subscriber.on('message', (channel: string, raw: string) => {
      if (channel !== PERMISSIONS_INVALIDATION_CHANNEL) return;

      const notice = receiveInvalidation(raw);
      if (notice === null) return;
      // As before the extraction: whatever goes wrong after reading it also empties
      // everything, so a failed rebuild never leaves stale permissions behind.
      try {
        onChange(notice.guildId, notice.userId);
      } catch {
        unreadable(raw);
      }
    });
  }

  return {
    permissionsIn,
    whoCanView,
    canView,
    serverPermissions,
    managesServer,
    canViewStats,
    invalidateGuild,
    receiveInvalidation,
    listen,
    clear,
    size: () => cache.size,
  };
}

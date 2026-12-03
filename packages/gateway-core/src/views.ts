/**
 * Each member's view of a server: the channels they see, the roles, and their permissions
 * already resolved (docs/03, `Server`). The view itself is computed in memory by
 * `serverViewFor` (@klang/db); here, loading it in bulk and rebuilding it when something
 * changes.
 *
 * Querying Postgres here is fine: it's done on connecting (the READY) and after an
 * invalidation, never per event. The fanout uses only what this leaves in memory.
 */
import {
  SERVERS_PER_USER_LIMIT,
  eq,
  followedThreadsOf,
  loadMemberRecords,
  loadServers,
  memberRecordKey,
  schema,
  serverIdsOf,
  serverViewFor,
  type Database,
  type FollowedThread,
  type MemberRecord,
  type ServerData,
} from '@klang/db';
import type { Server } from '@klang/shared';

import type { TimeoutWatcher } from './timeouts.js';

/** Cap on private conversations in the READY. Above it, they're loaded on demand. */
export const PRIVATE_CHANNELS_LIMIT = 200;

/** All of someone's guilds, of any type: the ones to subscribe to. */
export async function guildIdsOf(db: Database, userId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ guildId: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, userId))
    .limit(PRIVATE_CHANNELS_LIMIT + SERVERS_PER_USER_LIMIT);

  return rows.map((row) => row.guildId);
}

/**
 * Someone's servers, each with the channels they see and their permissions already
 * resolved. Eleven queries for all of them, all at once, whether it's two servers or a hundred: what's the
 * same for everyone is fetched in bulk and permissions are computed in memory.
 *
 * With the active threads they follow in a channel they see (docs/03, threads). And if
 * they're timed out somewhere, `timeouts` is told, so that the view is rebuilt with their
 * permissions back when it ends.
 *
 * Also what the views were made from, by guild id: `data` (channels, roles with their
 * `compat_permissions` and `application_id`, emojis, stickers and the raw overwrites in
 * `overwriteRows`) and `members` (their record in each, by `memberRecordKey`). The people's
 * gateway only sends `servers`; the bots' one builds Discord's `GUILD_CREATE` from the rest,
 * without going back to Postgres (docs/12, 12.3).
 */
export async function serverViewsOf(
  db: Database,
  userId: bigint,
  timeouts: TimeoutWatcher,
): Promise<{
  servers: Server[];
  threads: FollowedThread[];
  data: ReadonlyMap<string, ServerData>;
  members: ReadonlyMap<string, MemberRecord>;
}> {
  // All at once, in one round trip (Klang 0.0.27): the list of their servers only gives the
  // order, and the rest asks for "their servers" as a subquery (`ServerScope`) instead of waiting
  // for it. With the active threads they follow (docs/03, threads).
  const scope = { memberOf: userId };
  const [ids, data, memberCards, followed] = await Promise.all([
    serverIdsOf(db, userId),
    loadServers(db, scope),
    loadMemberRecords(db, scope, [userId]),
    followedThreadsOf(db, userId, scope),
  ]);

  const visibleThreads: FollowedThread[] = [];
  const servers = ids.flatMap((id) => {
    const serverData = data.get(id.toString());
    const memberCard = memberCards.get(memberRecordKey(id, userId));
    const view =
      serverData && memberCard
        ? serverViewFor(serverData, userId, memberCard, followed.get(id.toString()) ?? [])
        : null;
    // Their read states go with the rest, only of the threads that made it into the view.
    if (view?.threads !== undefined) {
      const kept = new Set(view.threads.map((thread) => thread.id));
      for (const entry of followed.get(id.toString()) ?? []) {
        if (kept.has(entry.row.id.toString())) visibleThreads.push(entry);
      }
    }
    // If they're timed out, when it ends the view is rebuilt with their permissions back.
    if (view) {
      timeouts.watch(view.id, userId.toString(), memberCard?.communicationDisabledUntil);
    }
    return view ? [view] : [];
  });
  return { servers, threads: visibleThreads, data, members: memberCards };
}

/**
 * The fresh view of one server for several members, to send them again after a change
 * (`GUILD_CREATE`). `views` by user id: `null` for whoever is no longer a member (they get a
 * `GUILD_DELETE`). Returns null if it isn't a server (DMs and groups are invalidated too, but
 * they have no server view: their shape is different and arrives through `CHANNEL_UPDATE`).
 *
 * What's the same for everyone —channels, roles, overwrites— is fetched once, and each
 * person's permissions are computed in memory: rebuilding it for two thousand connected is
 * the same four queries as for one. Timeouts are watched (or dropped) as in `serverViewsOf`.
 * With `data` and `members`, as there (the bots' gateway diffs them against the previous ones).
 */
export async function memberViewsOf(
  db: Database,
  guildId: string,
  userIds: readonly bigint[],
  timeouts: TimeoutWatcher,
): Promise<{
  views: Map<bigint, Server | null>;
  data: ServerData;
  members: ReadonlyMap<string, MemberRecord>;
} | null> {
  const [data, memberCards] = await Promise.all([
    loadServers(db, [BigInt(guildId)]),
    loadMemberRecords(db, [BigInt(guildId)], userIds),
  ]);

  const serverData = data.get(guildId);
  if (!serverData) return null;

  const views = new Map<bigint, Server | null>();
  for (const userId of userIds) {
    const memberCard = memberCards.get(memberRecordKey(guildId, userId));
    const view = memberCard ? serverViewFor(serverData, userId, memberCard) : null;
    // Timed out (or no longer): when it ends, another view with their permissions back (docs/04).
    timeouts.watch(
      guildId,
      userId.toString(),
      view ? memberCard?.communicationDisabledUntil : null,
    );
    views.set(userId, view);
  }
  return { views, data: serverData, members: memberCards };
}

/**
 * A channel overwrite as stored, in the shape `@klang/bot-api` reads (its `OverwriteSource`):
 * the role's or member's id, its type, and Klang's and the compat bits.
 */
export interface RawOverwrite {
  readonly id: string;
  readonly type: 'role' | 'member';
  readonly allow: bigint;
  readonly deny: bigint;
  readonly compatAllow: bigint | null;
  readonly compatDeny: bigint | null;
}

/**
 * A channel's raw overwrites and, if it's in a category, the category's: what Discord's
 * `permission_overwrites` is built from (bot-api's `toApiChannel`, which flattens both). From
 * the `ServerData` already loaded: no query. Empty if the data carries no `overwriteRows`.
 */
export function rawOverwritesOf(
  data: ServerData,
  channelId: string,
): { overwrites: RawOverwrite[]; categoryOverwrites: RawOverwrite[] | null } {
  const toRaw = (key: string): RawOverwrite[] =>
    (data.overwriteRows?.get(key) ?? []).map((row) => ({
      id: row.targetId.toString(),
      type: row.targetType,
      allow: row.allow,
      deny: row.deny,
      compatAllow: row.compatAllow,
      compatDeny: row.compatDeny,
    }));
  const channel = data.channels.find((row) => row.id.toString() === channelId);
  const parentId = channel?.parentId ?? null;
  return {
    overwrites: toRaw(channelId),
    categoryOverwrites: parentId === null ? null : toRaw(parentId.toString()),
  };
}

/** Who a pending rebuild is for: some members (by id), or everyone connected. */
export type ViewTargets = ReadonlySet<string> | 'all';

export interface ViewSchedulerOptions {
  /** Whether this process has anyone from that guild connected: if not, nothing is scheduled. */
  readonly isWatched: (guildId: string) => boolean;
  /** Rebuilds the views (for the people's gateway, through its event queue). */
  readonly rebuild: (guildId: string, who: ViewTargets) => void;
  /** By default `VIEWS_DEBOUNCE_MS`. */
  readonly debounceMs?: number;
}

export const VIEWS_DEBOUNCE_MS = 100;

/**
 * Server views pending a rebuild: by guild, for whom (or for everyone).
 *
 * Changes arrive in bursts —creating a channel and giving it two overwrites are three
 * notices within a few milliseconds— and rebuilding the view three times in a row adds
 * nothing. They're gathered for a moment and rebuilt only once.
 *
 * Returns the function to call on every change (a `perms:invalidate` notice, the end of a
 * timeout): `userId` null means everyone in the guild.
 */
export function createViewScheduler(
  options: ViewSchedulerOptions,
): (guildId: string, userId: string | null) => void {
  const debounceMs = options.debounceMs ?? VIEWS_DEBOUNCE_MS;
  const pendingViews = new Map<string, Set<string> | 'all'>();
  let viewsTimer: NodeJS.Timeout | null = null;

  return (guildId, userId) => {
    // If nobody from that server is on this instance, there's nothing to rebuild.
    if (!options.isWatched(guildId)) return;

    const current = pendingViews.get(guildId);
    if (userId === null || current === 'all') pendingViews.set(guildId, 'all');
    else pendingViews.set(guildId, new Set([...(current ?? []), userId]));

    viewsTimer ??= setTimeout(() => {
      viewsTimer = null;
      const pendingBatch = new Map(pendingViews);
      pendingViews.clear();

      for (const [id, who] of pendingBatch) options.rebuild(id, who);
    }, debounceMs);
  };
}

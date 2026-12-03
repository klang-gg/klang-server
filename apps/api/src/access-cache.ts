/**
 * The conversation access cache (docs/04, cache; docs/01, a message's path).
 *
 * Sending, editing, reacting, reading or sending "is typing" always start with the same
 * question: can this user do this in this channel? Resolving it is a Postgres query
 * (`resolveChannelAccess`), and in production each one is a 6 ms round trip. Here the
 * answer is kept **in the process's memory**, like the gateway does with its permissions:
 * with a warm cache, the permission check doesn't touch the database.
 *
 * **What's kept.** Only what came out fine: a member, with `VIEW_CHANNEL` and, in a DM,
 * open. What ends in a 404 or a closed DM is asked again every time (it's the rare case,
 * and a closed DM can open as soon as the other user writes).
 *
 * **What isn't kept.** Whether the server is suspended (a Valkey set) and whether the
 * account is sanctioned (`requireSession`): they're checked on every request, as before.
 *
 * **Invalidation.** Through the events that already exist (`gateway.ts`): everything that
 * changes who can do what in a server publishes an event (roles, overwrites, channels,
 * members, owner, the whole server) or calls `invalidatePermissions`, and that drops what's
 * stored for that server. What changes whether a DM is open (friendships, blocks, "Who can
 * send you direct messages", leaving a mutual server) publishes an event to the
 * user, and that drops theirs and the DMs they're in. First in this process, right away,
 * and then in the other APIs through Valkey (`access:invalidate`). When in doubt,
 * invalidate.
 *
 * **Races.** A resolution that started before an invalidation isn't stored when it
 * finishes (`generacion`): it could bring what was there before the change.
 *
 * **Safety net.** Each entry is valid for 60 s at most, in case some change went
 * unannounced; and if the listening connection drops, everything is emptied when it comes
 * back (some notice may have been lost).
 *
 * **What expires on its own.** Someone's timeout (docs/04, timeouts) ends without anyone
 * notifying: a timed-out user's entry is kept at most until it ends (`hasta`).
 */
import { Valkey } from 'iovalkey';

import { env } from './env.js';
import { logger } from './logger.js';

/** The Valkey channel the APIs notify each other through. Separate from the gateway's (`perms:invalidate`). */
export const INVALIDATION_CHANNEL = 'access:invalidate';

/** The longest an entry lives without anyone invalidating it. */
const TTL_MS = 60_000;
/** Max entries; beyond that, the oldest go. Each one is a few hundred bytes. */
const MAX_ENTRIES = 50_000;

export interface CacheScope {
  readonly guildId?: string;
  readonly userId?: string;
}

interface Entry<T> {
  readonly value: T;
  readonly expiresAt: number;
  readonly guildId: string;
  readonly userId: string;
  /** In a DM, the other user: a change of theirs invalidates it too. */
  readonly dmOther: string | null;
}

/**
 * A cache per `channel:user`, with indexes by server and by user to invalidate without
 * walking all of it. Generic so it can be tested without Postgres or Valkey.
 */
export class AccessCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly byGuild = new Map<string, Set<string>>();
  private readonly byUser = new Map<string, Set<string>>();
  private currentGeneration = 0;

  constructor(
    private readonly ttlMs = TTL_MS,
    private readonly maxEntries = MAX_ENTRIES,
    private readonly now: () => number = Date.now,
  ) {}

  /** Grab it when starting to resolve and pass it to `guardar`: if it changed, it isn't stored. */
  get generation(): number {
    return this.currentGeneration;
  }

  get size(): number {
    return this.entries.size;
  }

  get(channelId: bigint, userId: bigint): T | null {
    const key = `${channelId.toString()}:${userId.toString()}`;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.remove(key);
      return null;
    }
    return entry.value;
  }

  set(
    data: {
      readonly channelId: bigint;
      readonly userId: bigint;
      readonly guildId: bigint;
      readonly dmOtherUserId: bigint | null;
      readonly value: T;
      /** If what's stored stops being valid by itself at a given time (ms): the end of a timeout. */
      readonly until?: number | null | undefined;
    },
    generationAtStart: number,
  ): void {
    // Something was invalidated while resolving: what was resolved may predate the change.
    if (generationAtStart !== this.currentGeneration) return;

    const key = `${data.channelId.toString()}:${data.userId.toString()}`;
    this.remove(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }

    const entry: Entry<T> = {
      value: data.value,
      expiresAt: Math.min(this.now() + this.ttlMs, data.until ?? Number.POSITIVE_INFINITY),
      guildId: data.guildId.toString(),
      userId: data.userId.toString(),
      dmOther: data.dmOtherUserId?.toString() ?? null,
    };
    this.entries.set(key, entry);
    addToIndex(this.byGuild, entry.guildId, key);
    addToIndex(this.byUser, entry.userId, key);
    if (entry.dmOther !== null) addToIndex(this.byUser, entry.dmOther, key);
  }

  /** Drops a server's entries, a user's (and their DMs) or, without a scope, everything. */
  forget(scope: CacheScope | null): void {
    this.currentGeneration++;
    if (scope === null || (scope.guildId === undefined && scope.userId === undefined)) {
      this.entries.clear();
      this.byGuild.clear();
      this.byUser.clear();
      return;
    }
    if (scope.guildId !== undefined) {
      for (const key of [...(this.byGuild.get(scope.guildId) ?? [])]) this.remove(key);
    }
    if (scope.userId !== undefined) {
      for (const key of [...(this.byUser.get(scope.userId) ?? [])]) this.remove(key);
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    removeFromIndex(this.byGuild, entry.guildId, key);
    removeFromIndex(this.byUser, entry.userId, key);
    if (entry.dmOther !== null) removeFromIndex(this.byUser, entry.dmOther, key);
  }
}

function addToIndex(index: Map<string, Set<string>>, id: string, key: string): void {
  const keys = index.get(id);
  if (keys) keys.add(key);
  else index.set(id, new Set([key]));
}

function removeFromIndex(index: Map<string, Set<string>>, id: string, key: string): void {
  const keys = index.get(id);
  if (!keys) return;
  keys.delete(key);
  if (keys.size === 0) index.delete(id);
}

/**
 * What gets emptied by the notices: the access cache and any other that depends on a
 * server's structure (the AutoMod rules, automod/cache.ts).
 */
export interface Forgettable {
  forget(alcance: CacheScope | null): void;
}

/** This process's caches that get invalidated by the notices. */
const listeningCaches = new Set<Forgettable>();

export function registerCache<T extends Forgettable>(cache: T): T {
  listeningCaches.add(cache);
  return cache;
}

/** Invalidates in this process, right away. */
export function forgetInThisProcess(scope: CacheScope | null): void {
  for (const cache of listeningCaches) cache.forget(scope);
}

let subscriber: Valkey | null = null;

/**
 * Listens to the other APIs' notices. Its own connection (a subscribed one can't do
 * anything else), opened on startup. If it drops, when it comes back it empties
 * everything: while it was down some notice may have been lost.
 */
export function subscribeToAccessInvalidations(): void {
  if (subscriber) return;
  subscriber = new Valkey(env.VALKEY_URL);
  let firstTime = true;
  subscriber.on('ready', () => {
    if (!firstTime) forgetInThisProcess(null);
    firstTime = false;
  });
  subscriber.on('message', (channel: string, raw: string) => {
    if (channel !== INVALIDATION_CHANNEL) return;
    try {
      const { guildId, userId } = JSON.parse(raw) as CacheScope;
      forgetInThisProcess({
        ...(typeof guildId === 'string' ? { guildId } : {}),
        ...(typeof userId === 'string' ? { userId } : {}),
      });
    } catch {
      // Unreadable: everything out. Overdoing it costs a few queries; falling short, a leak.
      forgetInThisProcess(null);
    }
  });
  subscriber.subscribe(INVALIDATION_CHANNEL).catch((error: unknown) => {
    logger.error({ err: error }, 'access: cannot listen to invalidations');
  });
}

export async function unsubscribeFromInvalidations(): Promise<void> {
  const connection = subscriber;
  subscriber = null;
  if (connection) await connection.quit().catch(() => undefined);
}

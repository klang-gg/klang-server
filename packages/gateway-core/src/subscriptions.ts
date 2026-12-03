/**
 * Which local sessions listen to which Valkey channel, and the subscription to those channels.
 *
 * The API publishes every event in `guild:{id}` or `user:{id}` (apps/api/src/gateway.ts).
 * Each instance subscribes **only** to the channels of the sessions it serves:
 * if who belongs to what had to be checked on every event, the fanout would end up querying
 * Postgres, which is exactly what docs/03 forbids. It subscribes with the first local
 * session of a channel and unsubscribes with the last.
 *
 * The bots' gateway (docs/12, 12.3) listens to the same channels: a bot is a member like any
 * other, with its `guild:{id}` and its `user:{botId}`.
 */
import type { Subscriber } from './types.js';

export function userChannel(userId: bigint | string): string {
  return `user:${userId.toString()}`;
}

export function guildChannel(guildId: bigint | string): string {
  return `guild:${guildId.toString()}`;
}

export interface SubscriptionRegistry {
  /** The local sessions of a person, by their id. */
  readonly sessionsOfUser: (userId: string) => ReadonlySet<string> | undefined;
  /** The local sessions in a guild (server, DM or group), by its id. */
  readonly sessionsOfGuild: (guildId: string) => ReadonlySet<string> | undefined;
  /** Whether any local session is in that guild: if not, there's no view to rebuild. */
  readonly hasGuild: (guildId: string) => boolean;
  /**
   * Adds the session to its person's channel, subscribing if it's the first one here.
   * Returns once subscribed.
   */
  readonly addUser: (userId: bigint, sessionId: string) => Promise<void>;
  /**
   * Takes the session out of its person's channel. Returns true if it was the last one here:
   * the channel is unsubscribed (without awaiting) and the caller drops what it keeps per person.
   */
  readonly removeUser: (userId: bigint, sessionId: string) => boolean;
  /**
   * Adds the session to those guilds, all at once with no wait in between (a close in the
   * middle can't leave half of them behind), and subscribes to the ones that are new here.
   */
  readonly addGuilds: (guildIds: readonly bigint[], sessionId: string) => Promise<void>;
  /**
   * Removes a session from a guild: it stops getting what happens there.
   *
   * Called on leaving, on being kicked or banned, and when rebuilding the view turns out they
   * are no longer a member. Without this, the subscription would stay open until reconnecting
   * and they'd keep getting joins, leaves and presences from a server they're no longer in.
   */
  readonly releaseGuild: (sessionId: string, guildId: string) => void;
  /** Removes a session from every guild it was in (its connection has closed). */
  readonly releaseAllGuilds: (sessionId: string) => void;
}

export interface SubscriptionRegistryOptions {
  readonly subscriber: Subscriber;
  /** An unsubscribe that failed (it isn't awaited): log it and report it. */
  readonly onUnsubscribeError: (error: unknown) => void;
}

/** Returns true if it's the first local session for that key: it has to subscribe. */
function track(registry: Map<string, Set<string>>, key: string, sessionId: string): boolean {
  const existing = registry.get(key);

  if (existing) {
    existing.add(sessionId);
    return false;
  }

  registry.set(key, new Set([sessionId]));
  return true;
}

/** Returns true if it was the last one: it has to unsubscribe. */
function untrack(registry: Map<string, Set<string>>, key: string, sessionId: string): boolean {
  const existing = registry.get(key);
  if (!existing) return false;

  existing.delete(sessionId);
  if (existing.size > 0) return false;

  registry.delete(key);
  return true;
}

export function createSubscriptionRegistry(
  options: SubscriptionRegistryOptions,
): SubscriptionRegistry {
  const { subscriber, onUnsubscribeError } = options;

  /** Local sessions by user, to write without asking anyone outside. */
  const sessionsByUser = new Map<string, Set<string>>();
  /** And by guild, which is where messages travel. */
  const sessionsByGuild = new Map<string, Set<string>>();

  function releaseGuild(sessionId: string, guildId: string): void {
    if (untrack(sessionsByGuild, guildId, sessionId)) {
      subscriber.unsubscribe(guildChannel(guildId)).catch(onUnsubscribeError);
    }
  }

  return {
    sessionsOfUser: (userId) => sessionsByUser.get(userId),
    sessionsOfGuild: (guildId) => sessionsByGuild.get(guildId),
    hasGuild: (guildId) => sessionsByGuild.has(guildId),

    async addUser(userId, sessionId) {
      if (track(sessionsByUser, userId.toString(), sessionId)) {
        await subscriber.subscribe(userChannel(userId));
      }
    },

    removeUser(userId, sessionId) {
      if (!untrack(sessionsByUser, userId.toString(), sessionId)) return false;
      subscriber.unsubscribe(userChannel(userId)).catch(onUnsubscribeError);
      return true;
    },

    async addGuilds(guildIds, sessionId) {
      const fresh = guildIds.filter((guildId) =>
        track(sessionsByGuild, guildId.toString(), sessionId),
      );
      if (fresh.length > 0) await subscriber.subscribe(...fresh.map(guildChannel));
    },

    releaseGuild,

    releaseAllGuilds(sessionId) {
      for (const [guildKey, members] of sessionsByGuild) {
        if (members.has(sessionId)) releaseGuild(sessionId, guildKey);
      }
    },
  };
}

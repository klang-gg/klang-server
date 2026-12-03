/**
 * The client's side of "Who can see your status" (Klang 0.0.28, R6; docs/03, who sees your status).
 *
 * The gateway never filters a presence per person (docs/01, "El reparto"): it decides per path
 * (`isPresenceVisibleOnPath`, @klang/shared) and serialises each path once. So the same person
 * can arrive `online` through a friend's channel and `offline` through a server's, and both are
 * right for that path. The client keeps one presence **per path** and shows the most visible.
 *
 * The paths, and where each comes from:
 * - `guild:<id>`: a `PRESENCE_UPDATE` with exactly that guild in `guildIds` (a server, a DM or a
 *   group), and the statuses, games and custom statuses of a `GUILD_MEMBERS_CHUNK` of that guild;
 * - `friend`: a `PRESENCE_UPDATE` with an empty `guildIds` (the friend's channel, and the one the
 *   API sends on becoming friends, already computed for that friend);
 * - `seed`: what the `READY` brings, already computed for this viewer (`isPresenceVisibleTo`).
 *
 * Every `PRESENCE_UPDATE` is **live**: the gateway announces a change to all the person's paths
 * at once (one Valkey pipeline), and the API's one on becoming friends is computed for that
 * viewer. So a live one drops the seed: from then on the paths say it. A members page is a
 * snapshot of one path, not a change: it never drops the seed (with "only friends", a friend's
 * seed says `online` and that server's page says `offline`; both stay, and the seed wins).
 *
 * About yourself there are no paths: your own channel brings your chosen status (docs/03).
 *
 * A path stops counting when you stop being on it: leaving a guild (`GUILD_DELETE`, or the
 * `CHANNEL_DELETE` of a group you leave) drops its `guild:<id>` for everyone; a
 * `RELATIONSHIP_REMOVE` drops that person's `friend`. A `READY` starts again from scratch.
 */
import type { Activity, CustomStatus, PresenceStatus } from '@klang/shared';

/** What a path says of a person. */
export interface PathPresence {
  readonly status: PresenceStatus;
  readonly activity: Activity | null;
  readonly customStatus: CustomStatus | null;
}

/** A person's presences by path. In insertion order: the last one set is the newest. */
export type PresencePaths = Readonly<Record<string, PathPresence>>;

export const FRIEND_PRESENCE_PATH = 'friend';
export const SEED_PRESENCE_PATH = 'seed';

/** The path of a guild's channel (a server, a DM or a group). */
export function guildPresencePath(guildId: string): string {
  return `guild:${guildId}`;
}

/**
 * The path a `PRESENCE_UPDATE` about **someone else** came through, from its `guildIds`: empty,
 * their friend channel; otherwise, the guild it names (one, since October 2026; only your own
 * channel carries more, and that one is about you).
 */
export function presencePathKey(guildIds: readonly string[]): string {
  const [first] = guildIds;
  return first === undefined ? FRIEND_PRESENCE_PATH : guildPresencePath(first);
}

/** The paths with `path` set to `presence`, as the newest. For snapshots: the seed stays. */
export function withPathPresence(
  paths: PresencePaths,
  path: string,
  presence: PathPresence,
): PresencePaths {
  const { [path]: _previous, ...rest } = paths;
  return { ...rest, [path]: presence };
}

/** The same with a live `PRESENCE_UPDATE`: it also drops the seed. */
export function withLivePresence(
  paths: PresencePaths,
  path: string,
  presence: PathPresence,
): PresencePaths {
  const { [SEED_PRESENCE_PATH]: _seed, ...rest } = paths;
  return withPathPresence(rest, path, presence);
}

/** The paths without `path` (you left that guild, or you're no longer friends). */
export function withoutPresencePath(paths: PresencePaths, path: string): PresencePaths {
  if (!(path in paths)) return paths;
  const { [path]: _dropped, ...rest } = paths;
  return rest;
}

/**
 * What to show: the newest path that doesn't say `offline`, or, if they all do, the newest one.
 * `null` with no path at all (nothing known: paint them offline). A path only carries the real
 * presence where it may be seen and `offline` elsewhere, so any non-offline one is the truth, and
 * the newest among them has the latest change.
 */
export function mostVisiblePresence(paths: PresencePaths): PathPresence | null {
  const all = Object.values(paths);
  for (let i = all.length - 1; i >= 0; i--) {
    const presence = all[i];
    if (presence && presence.status !== 'offline') return presence;
  }
  return all.at(-1) ?? null;
}

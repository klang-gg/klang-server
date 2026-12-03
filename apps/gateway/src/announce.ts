/**
 * Announcing a presence (docs/03, presence and who sees your status; docs/01, "El reparto").
 *
 * A presence travels by **paths**, and never per person: once to the channel of each guild the
 * person is in (a server, a DM or a group) and once to the channel of each friend. Each path
 * carries what its kind may see under the person's "Who can see your status" (Klang 0.0.28, R6,
 * `isPresenceVisibleOnPath`): the real presence, or `offline` with no game and no custom status.
 * The client keeps one presence per path and shows the most visible (`mostVisiblePresence`).
 *
 * The cost is the same as before 0.0.28: two Postgres queries per announcement and not per
 * recipient (the guilds, now with their type in the same row, and the friends), the setting from
 * the session (`presenceAudience`, like `showActivity`), and everything published in one Valkey
 * pipeline. Each guild's frame is serialized once (it names its guild), and the friends' once for
 * all of them.
 */
import { SERVERS_PER_USER_LIMIT, and, eq, schema, type Database } from '@klang/db';
import { PRIVATE_CHANNELS_LIMIT, userChannel } from '@klang/gateway-core';
import { GatewayEvent } from '@klang/protocol';
import {
  isPresenceVisibleOnPath,
  type PresenceAudience,
  type PresencePathKind,
  type PresenceStatus,
} from '@klang/shared';

import { db } from './db.js';
import { publicStatusOf, shownPresenceOf, type ShownPresence } from './presence.js';
import { valkey } from './valkey.js';

/** Cap on friendships: the same the READY brings in `relationships`. */
const FRIENDSHIPS_LIMIT = 1000;

/** A guild someone is in, with the kind of path its channel is. */
export interface GuildPath {
  readonly id: bigint;
  readonly kind: Exclude<PresencePathKind, 'friend'>;
}

/**
 * Someone's guilds with their type: the list `guildIdsOf` gives (gateway-core), with the type in
 * the same row (a join by the primary key of `guilds`). The type is what says which path each one
 * is. Index: `guild_members_user_id_idx`.
 */
export async function guildPathsOf(userId: bigint, database: Database = db): Promise<GuildPath[]> {
  const rows = await database
    .select({ id: schema.guildMembers.guildId, kind: schema.guilds.type })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(eq(schema.guildMembers.userId, userId))
    .limit(PRIVATE_CHANNELS_LIMIT + SERVERS_PER_USER_LIMIT);
  return rows;
}

/**
 * Someone's friends (friendships only: neither requests nor blocks). They're who also get told
 * about their presence through their channel (docs/03, presence for friends). One query by
 * primary key (`user_id`, `target_id`), per announcement and not per recipient.
 */
export async function friendsOf(userId: bigint, database: Database = db): Promise<bigint[]> {
  const rows = await database
    .select({ targetId: schema.relationships.targetId })
    .from(schema.relationships)
    .where(and(eq(schema.relationships.userId, userId), eq(schema.relationships.type, 'friend')))
    .limit(FRIENDSHIPS_LIMIT);

  return rows.map((row) => row.targetId);
}

/** What an announcement is made of: everything already read. */
export interface PresenceAnnouncement {
  readonly userId: bigint;
  /** The chosen status (`invisible` included), as their own tabs must see it. */
  readonly status: PresenceStatus;
  readonly audience: PresenceAudience;
  readonly guilds: readonly GuildPath[];
  readonly friends: readonly bigint[];
  /**
   * Their game and custom status, if they show as anything but offline (or, with `toOwnTabs`,
   * always: their own tabs see their custom status while invisible).
   */
  readonly shown: ShownPresence;
  /** Also to their own tabs (they changed their status by hand). */
  readonly toOwnTabs: boolean;
}

const HIDDEN: ShownPresence = { activity: null, customStatus: null };

/**
 * The frames of an announcement, as `[channel, payload]` pairs. Pure: who gets what is decided
 * here, from the paths, without knowing who is on the other side.
 *
 * - Their own channel (only with `toOwnTabs`): the chosen status and all their guilds. It isn't a
 *   path: you always see yourself as you chose.
 * - Each guild: only that guild in `guildIds` (October 2026: nobody is told which others you're
 *   in), with the real presence if `isPresenceVisibleOnPath` lets that kind see it, and
 *   `offline` with nothing otherwise.
 * - Each friend: empty `guildIds`, and the same rule for the `friend` path. One payload for all.
 *
 * Offline (or invisible) is offline everywhere, with no game and no custom status.
 */
export function presenceFrames(announcement: PresenceAnnouncement): [string, string][] {
  const { userId, status, audience, guilds, friends, toOwnTabs } = announcement;
  const publicStatus = publicStatusOf(status);
  const real = publicStatus === 'offline' ? HIDDEN : announcement.shown;
  const id = userId.toString();
  const event = (
    eventStatus: PresenceStatus,
    shown: ShownPresence,
    guildIds: readonly string[],
  ): string =>
    JSON.stringify({
      event: GatewayEvent.PRESENCE_UPDATE,
      data: {
        userId: id,
        status: eventStatus,
        guildIds,
        activity: shown.activity,
        customStatus: shown.customStatus,
      },
    });
  // What a path gets: the real presence, or `offline` with nothing.
  const onPath = (kind: PresencePathKind, guildIds: readonly string[]): string =>
    isPresenceVisibleOnPath(audience, kind)
      ? event(publicStatus, real, guildIds)
      : event('offline', HIDDEN, guildIds);

  const frames: [string, string][] = [];
  if (toOwnTabs) {
    frames.push([
      userChannel(userId),
      event(
        status,
        // Your custom status is yours even while you're invisible (U2); the game isn't shown.
        { activity: real.activity, customStatus: announcement.shown.customStatus },
        guilds.map((guild) => guild.id.toString()),
      ),
    ]);
  }
  for (const guild of guilds) {
    const guildId = guild.id.toString();
    frames.push([`guild:${guildId}`, onPath(guild.kind, [guildId])]);
  }
  if (friends.length > 0) {
    const toFriends = onPath('friend', []);
    for (const friend of friends) frames.push([userChannel(friend), toFriends]);
  }
  return frames;
}

/**
 * Announces that someone has come in, changed status, changed who sees it or left.
 *
 * To their **own** channel only when they've changed status by hand (`toOwnTabs`). Not on coming
 * in or leaving: presence belongs to the person, not the session, so opening a second tab doesn't
 * change anything the others need to know, and when the last one closes there's none left to tell.
 *
 * Two queries and one Valkey read, all at once, and one pipeline to publish: with many friends
 * (or servers) it would be hundreds of PUBLISHes in a row.
 */
export async function announcePresence(
  userId: bigint,
  status: PresenceStatus,
  audience: PresenceAudience,
  toOwnTabs = false,
): Promise<void> {
  const visible = publicStatusOf(status) !== 'offline';
  const [guilds, friends, shown] = await Promise.all([
    guildPathsOf(userId),
    friendsOf(userId),
    // Your own tabs get your custom status even while you're invisible (U2): it's still yours.
    visible || toOwnTabs ? shownPresenceOf(userId) : HIDDEN,
  ]);
  const batch = valkey.pipeline();
  for (const [channel, payload] of presenceFrames({
    userId,
    status,
    audience,
    guilds,
    friends,
    shown,
    toOwnTabs,
  })) {
    batch.publish(channel, payload);
  }
  await batch.exec();
}

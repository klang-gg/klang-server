/**
 * What two users have in common: the servers and the friends they share. The profile in a
 * DM's right column shows it (October 2026), like in Discord.
 */
import { and, asc, eq, inArray, isNull, schema } from '@klang/db';
import { ErrorCode, type Mutuals } from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { toPublicUser } from './serializers.js';
import { SUSPENDED_GUILDS } from './validity.js';
import { valkey } from './valkey.js';

/** How many of each at most. One more server doesn't change what's shown. */
const CAP = 100;

/** The guilds (of any type) someone is in: what gets intersected. */
function guildsOf(userId: bigint) {
  return db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, userId));
}

/** Someone's friends. */
function friendsOf(userId: bigint) {
  return db
    .select({ id: schema.relationships.targetId })
    .from(schema.relationships)
    .where(and(eq(schema.relationships.userId, userId), eq(schema.relationships.type, 'friend')));
}

/**
 * Mutual servers and friends between the viewer and another user.
 *
 * Only if they already have something to do with each other: they share some guild (a DM,
 * a group or a server) or there's a relationship between them (friendship, request,
 * block). Otherwise, 404: otherwise, anyone with an id could find out whom every user on
 * the platform knows.
 *
 * If that user **has blocked you**, their friends don't show up: they have no reason to
 * show you whom they know. The servers do, because you already see they're in them (their
 * members), and hiding them would tell you about the block, which the blocked user has no
 * reason to know.
 *
 * And if that user has turned off "Show mutual servers and friends on my profile" (Klang 0.0.28,
 * R5), neither: nobody but them gets what they have in common with anyone. Asked at the same time
 * as the relationship, by the primary key of `user_settings`; still after the 404, so the setting
 * says nothing to whoever has nothing to do with them.
 *
 * Indexes: `guild_members (user_id)` and its key `(guild_id, user_id)`; `relationships` by
 * its key `(user_id, target_id)` (someone's friends also come from it: it's its prefix,
 * and `type` is filtered over that user's rows, which are few).
 */
export async function mutualsBetween(viewerId: bigint, targetId: bigint): Promise<Mutuals> {
  if (viewerId === targetId) return { mutualGuilds: [], mutualFriends: [] };
  const [{ blockedMe }, shown] = await Promise.all([
    relationshipWith(viewerId, targetId),
    showsMutuals(targetId),
  ]);
  if (!shown) return { mutualGuilds: [], mutualFriends: [] };
  return mutualsOf(viewerId, targetId, blockedMe);
}

/** Privacy › "Show mutual servers and friends on my profile" (R5). On by default. */
async function showsMutuals(userId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ show: schema.userSettings.showMutuals })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);
  return row?.show ?? true;
}

/**
 * Whether the viewer can see another user's profile: they share some guild or there's a
 * relationship between them (otherwise 404, see `enComun`). And whether that user has
 * blocked them, which isn't said: what they have no reason to show comes out empty. Used
 * by mutuals and by what they've played (juegos-recientes.ts).
 */
export async function relationshipWith(
  viewerId: bigint,
  targetId: bigint,
): Promise<{ readonly blockedMe: boolean }> {
  const [[shared], [relationship], [theirs]] = await Promise.all([
    db
      .select({ id: schema.guildMembers.guildId })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.userId, viewerId),
          inArray(schema.guildMembers.guildId, guildsOf(targetId)),
        ),
      )
      .limit(1),
    db
      .select({ type: schema.relationships.type })
      .from(schema.relationships)
      .where(
        and(eq(schema.relationships.userId, viewerId), eq(schema.relationships.targetId, targetId)),
      )
      .limit(1),
    db
      .select({ type: schema.relationships.type })
      .from(schema.relationships)
      .where(
        and(eq(schema.relationships.userId, targetId), eq(schema.relationships.targetId, viewerId)),
      )
      .limit(1),
  ]);
  if (!shared && !relationship) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return { blockedMe: theirs?.type === 'blocked' };
}

async function mutualsOf(viewerId: bigint, targetId: bigint, blockedMe: boolean): Promise<Mutuals> {
  const [guilds, friends, suspended] = await Promise.all([
    db
      .select({
        id: schema.guilds.id,
        name: schema.guilds.name,
        iconUrl: schema.guilds.iconUrl,
      })
      .from(schema.guildMembers)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
      .where(
        and(
          eq(schema.guildMembers.userId, viewerId),
          eq(schema.guilds.type, 'server'),
          inArray(schema.guildMembers.guildId, guildsOf(targetId)),
        ),
      )
      .orderBy(asc(schema.guilds.name))
      .limit(CAP),
    blockedMe
      ? Promise.resolve([])
      : db
          .select()
          .from(schema.users)
          .where(
            and(
              inArray(schema.users.id, friendsOf(viewerId)),
              inArray(schema.users.id, friendsOf(targetId)),
              isNull(schema.users.deletedAt),
            ),
          )
          .orderBy(asc(schema.users.displayName))
          .limit(CAP),
    valkey.smembers(SUSPENDED_GUILDS),
  ]);

  // A server suspended by the staff doesn't exist for anyone (docs/09).
  const excluded = new Set(suspended);
  return {
    mutualGuilds: guilds
      .filter((guild) => !excluded.has(guild.id.toString()))
      .map((guild) => ({
        id: guild.id.toString(),
        name: guild.name ?? '',
        iconUrl: guild.iconUrl,
      })),
    mutualFriends: friends.map(toPublicUser),
  };
}

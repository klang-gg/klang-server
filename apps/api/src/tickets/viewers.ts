/**
 * Who can see a ticket's channel, to rebuild only their view when that changes (opening,
 * closing, reopening, adding or removing someone, deleting it). Before, each of those
 * rebuilt the whole server's view for everyone connected (docs/09, the 0.0.22 review).
 *
 * Generous on purpose: rebuilding someone's view who didn't need it costs little; missing
 * someone leaves them with a stale channel list. So it's everyone named in the channel's
 * overwrites or its category's (members, and holders of a role allowed to see it there),
 * everyone with a role with `ADMINISTRATOR` and the owner. If `@everyone` may see it (the
 * channel doesn't deny it to them), or they're too many to name, `null`: the whole server,
 * as before.
 */
import { and, eq, inArray, or, schema, sql } from '@klang/db';
import { Permission, has } from '@klang/shared';

import { db } from '../db.js';

/** Beyond this many, the whole server is invalidated: one notice each would be more. */
const MAX_NAMED_VIEWERS = 500;
/** A channel and its category have a handful of overwrites; this is the cap of the query. */
const MAX_OVERWRITES = 1000;
/** The roles of a server (docs/04): far fewer than this. */
const MAX_ROLES = 250;

export async function ticketViewers(guildId: bigint, channelId: bigint): Promise<bigint[] | null> {
  const [channel] = await db
    .select({ parentId: schema.channels.parentId, ownerId: schema.guilds.ownerId })
    .from(schema.channels)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    .where(and(eq(schema.channels.id, channelId), eq(schema.channels.guildId, guildId)))
    .limit(1);
  if (!channel) return [];

  const channelIds = channel.parentId === null ? [channelId] : [channelId, channel.parentId];
  const overwrites = await db
    .select({
      channelId: schema.channelOverwrites.channelId,
      targetId: schema.channelOverwrites.targetId,
      targetType: schema.channelOverwrites.targetType,
      allow: schema.channelOverwrites.allow,
      deny: schema.channelOverwrites.deny,
    })
    .from(schema.channelOverwrites)
    .where(inArray(schema.channelOverwrites.channelId, channelIds))
    .limit(MAX_OVERWRITES);
  const members = overwrites.filter((o) => o.targetType === 'member').map((o) => o.targetId);
  const namedRoles = overwrites
    .filter((o) => o.targetType === 'role' && has(o.allow, Permission.VIEW_CHANNEL))
    .map((o) => o.targetId);
  // The roles denied the view on the channel itself: `@everyone`'s is the ticket's usual one.
  const deniedHere = new Set(
    overwrites
      .filter((o) => o.channelId === channelId && has(o.deny, Permission.VIEW_CHANNEL))
      .map((o) => o.targetId),
  );

  // The roles named there, and those with ADMINISTRATOR (they see every channel).
  const roles = await db
    .select({
      id: schema.roles.id,
      isEveryone: schema.roles.isEveryone,
      permissions: schema.roles.permissions,
    })
    .from(schema.roles)
    .where(
      and(
        eq(schema.roles.guildId, guildId),
        or(
          eq(schema.roles.isEveryone, true),
          namedRoles.length === 0 ? sql`false` : inArray(schema.roles.id, namedRoles),
          sql`(${schema.roles.permissions} & ${Permission.ADMINISTRATOR}) <> 0`,
        ),
      ),
    )
    .limit(MAX_ROLES);
  const everyone = roles.find((role) => role.isEveryone);
  if (
    everyone !== undefined &&
    (has(everyone.permissions, Permission.ADMINISTRATOR) ||
      (namedRoles.includes(everyone.id) && !deniedHere.has(everyone.id)))
  ) {
    return null;
  }
  const seeing = roles.filter((role) => !role.isEveryone);

  const holders =
    seeing.length === 0
      ? []
      : await db
          .selectDistinct({ userId: schema.memberRoles.userId })
          .from(schema.memberRoles)
          .where(
            and(
              // The primary key starts with `guild_id`: this goes over that server's rows.
              eq(schema.memberRoles.guildId, guildId),
              inArray(
                schema.memberRoles.roleId,
                seeing.map((role) => role.id),
              ),
            ),
          )
          .limit(MAX_NAMED_VIEWERS + 1);
  if (holders.length > MAX_NAMED_VIEWERS) return null;

  const owner = channel.ownerId === null ? [] : [channel.ownerId];
  return [...new Set([...members, ...holders.map((h) => h.userId), ...owner])];
}

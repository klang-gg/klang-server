/**
 * Who in a server has a permission at the server level, to send them what only they may
 * see (docs/03): the owner, and whoever has a role with it or with `ADMINISTRATOR`. Without
 * overwrites: it's for server-wide things (the bans), not a channel's.
 */
import { and, eq, inArray, or, schema, sql } from '@klang/db';
import { Permission } from '@klang/shared';

import { db } from './db.js';

/** The roles of a server (docs/04): far fewer than this. */
const MAX_ROLES = 250;

/**
 * The ids, at most `max`; `'everyone'` if `@everyone` has it, `'too-many'` if there are more.
 */
export async function membersWithGuildPermission(
  guildId: bigint,
  permission: bigint,
  max = 500,
): Promise<bigint[] | 'everyone' | 'too-many'> {
  const [guild] = await db
    .select({ ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!guild) return [];
  const roles = await db
    .select({ id: schema.roles.id, isEveryone: schema.roles.isEveryone })
    .from(schema.roles)
    .where(
      and(
        eq(schema.roles.guildId, guildId),
        or(
          sql`(${schema.roles.permissions} & ${permission}) = ${permission}`,
          sql`(${schema.roles.permissions} & ${Permission.ADMINISTRATOR}) <> 0`,
        ),
      ),
    )
    .limit(MAX_ROLES);
  if (roles.some((role) => role.isEveryone)) return 'everyone';

  const holders =
    roles.length === 0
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
                roles.map((role) => role.id),
              ),
            ),
          )
          .limit(max + 1);
  if (holders.length > max) return 'too-many';
  const owner = guild.ownerId === null ? [] : [guild.ownerId];
  return [...new Set([...holders.map((h) => h.userId), ...owner])];
}

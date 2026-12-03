/**
 * Which bots of a server hear something people's clients don't (docs/03, the bot gateway): the
 * AutoMod's events (0.0.27), the audit log's entries and who follows a thread (0.0.28, U6). The
 * API publishes those only on the `user:{botId}` channel of each bot that may know them, never on
 * the server's channel: the people's gateway would send them on to everyone.
 *
 * Always one query first, by the installations' index on `guild_id` (at most
 * `MAX_BOTS_PER_GUILD`): a server without bots asks nothing more. The permissions are then the
 * resolver's, as for anyone.
 */
import { eq, resolveForMany, resolvePermissions, schema } from '@klang/db';
import { MAX_BOTS_PER_GUILD, Permission, has } from '@klang/shared';

import { db } from './db.js';

/** The bots installed in a server. */
export async function installedBotsOf(guildId: bigint): Promise<bigint[]> {
  const installed = await db
    .select({ id: schema.applicationInstallations.applicationId })
    .from(schema.applicationInstallations)
    .where(eq(schema.applicationInstallations.guildId, guildId))
    .limit(MAX_BOTS_PER_GUILD);
  return installed.map((row) => row.id);
}

/**
 * The bots installed in the server with a permission in it (or `ADMINISTRATOR`, which the
 * resolver already turns into every permission).
 */
export async function botsWithGuildPermission(
  guildId: bigint,
  permission: bigint,
): Promise<bigint[]> {
  const installed = await installedBotsOf(guildId);
  if (installed.length === 0) return [];
  const resolved = await Promise.all(
    installed.map((id) => resolvePermissions(db, { userId: id, guildId })),
  );
  return installed.filter((_id, index) => has(resolved[index]?.permissions ?? 0n, permission));
}

/** The bots installed in the server that see one of its channels (`VIEW_CHANNEL`). */
export async function botsSeeingChannel(guildId: bigint, channelId: bigint): Promise<bigint[]> {
  const installed = await installedBotsOf(guildId);
  if (installed.length === 0) return [];
  const permissions = await resolveForMany(db, { guildId, channelId, userIds: installed });
  return installed.filter((id) =>
    has(permissions.get(id.toString()) ?? 0n, Permission.VIEW_CHANNEL),
  );
}

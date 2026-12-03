/**
 * A server's bans (`bans`, docs/02): one with a past `expires_at` no longer counts. Every
 * way into a server checks it (invite, Discovery and the Overture Pass server) and so does
 * the ban list. It isn't deleted when it expires: banning again overwrites it
 * (`banMember`) and unbanning deletes it.
 */
import { and, eq, gt, isNull, or, schema } from '@klang/db';

import { db } from './db.js';

/** The ban still stands: forever, or with its date yet to come. */
export function activeBan(now = new Date()) {
  return or(isNull(schema.bans.expiresAt), gt(schema.bans.expiresAt, now));
}

/** Whether someone has an active ban in a server. By the PK. */
export async function isBanned(guildId: bigint, userId: bigint): Promise<boolean> {
  const [ban] = await db
    .select({ userId: schema.bans.userId })
    .from(schema.bans)
    .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, userId), activeBan()))
    .limit(1);
  return ban !== undefined;
}

/**
 * Moderating someone in a server from their menu (docs/04, kick, ban and timeouts), shared by the
 * web and the phone (docs/19): the calls, and whether a member is timed out now. The server
 * decides (the permission, the hierarchy, the duration); the menus only offer what it would
 * accept (`userMenuEntries`, menu-entries.ts). Nothing is written to the store: the member leaves
 * the list with `GUILD_MEMBER_REMOVE`, and a timeout arrives with `GUILD_MEMBER_UPDATE`.
 */
import { isTimedOutNow, type GuildMember } from '@klang/shared';

import { api } from './api.js';

/** `DELETE /guilds/:id/members/:userId`: out of the server; an invite brings them back. */
export async function kickMember(guildId: string, userId: string): Promise<void> {
  await api.delete(`/api/v1/guilds/${guildId}/members/${userId}`);
}

/** `PUT /guilds/:id/bans/:userId`: out, and not back until someone revokes it. */
export async function banMember(guildId: string, userId: string, reason?: string): Promise<void> {
  await api.put(`/api/v1/guilds/${guildId}/bans/${userId}`, reason ? { reason } : {});
}

/** Time someone out for `seconds` from now, or remove it with `null`. */
export function timeoutMember(
  guildId: string,
  userId: string,
  seconds: number | null,
): Promise<GuildMember | null> {
  return seconds === null
    ? api.delete(`/api/v1/guilds/${guildId}/members/${userId}/timeout`)
    : api.put<GuildMember>(`/api/v1/guilds/${guildId}/members/${userId}/timeout`, { seconds });
}

/** Whether someone is timed out now, according to their member. */
export function isMemberTimedOutNow(
  member: Pick<GuildMember, 'communicationDisabledUntil'> | undefined,
  now = Date.now(),
): boolean {
  return isTimedOutNow(member?.communicationDisabledUntil, now);
}

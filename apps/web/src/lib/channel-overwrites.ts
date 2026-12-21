/**
 * A channel's Permissions list (Channel settings › Permissions, docs/08): what decides who can be
 * added and what a row goes back to when the API says no. Pure, so it's tested without React.
 *
 * A member's overwrite (Klang 0.0.32, U1) is the same as a role's for the API (docs/04, step 7):
 * `MANAGE_ROLES` in the channel, nothing one doesn't have, and a target below oneself. The list
 * only offers; the API decides.
 */
import type { GuildMember } from '@klang/shared';

import type { Overwrite } from './servers.js';

/** How many members the search shows at once: the rest, by typing more. */
export const MEMBER_RESULTS = 8;

/** The name a member goes by in this server. */
export function memberName(member: GuildMember): string {
  return member.nickname ?? member.user.displayName;
}

/**
 * The members that can be added: those loaded (and what the gateway found for the search, which
 * lands in the same place), without whoever already has an overwrite here. With a query, those
 * whose name in the server, display name or username contains it, without minding case. In
 * alphabetical order, `limit` at most.
 */
export function memberCandidates(
  members: Iterable<GuildMember>,
  query: string,
  taken: ReadonlySet<string>,
  compare: (a: string, b: string) => number,
  limit = MEMBER_RESULTS,
): GuildMember[] {
  const q = query.trim().toLowerCase();
  const matches = (member: GuildMember): boolean =>
    q === '' ||
    memberName(member).toLowerCase().includes(q) ||
    member.user.displayName.toLowerCase().includes(q) ||
    member.user.username.toLowerCase().includes(q);

  const byId = new Map<string, GuildMember>();
  for (const member of members) {
    if (!taken.has(member.user.id) && matches(member)) byId.set(member.user.id, member);
  }
  return [...byId.values()].sort((a, b) => compare(memberName(a), memberName(b))).slice(0, limit);
}

/**
 * After a save the API refused (the hierarchy, a permission one doesn't have): the row goes back
 * to what it had before that click. Unless something newer was written on top in the meantime,
 * which is what's shown then. Without anything before, the row's local copy goes.
 */
export function revertOverwrite(
  local: Readonly<Record<string, Overwrite>>,
  attempted: Overwrite,
  previous: Overwrite | undefined,
): Record<string, Overwrite> {
  const { [attempted.targetId]: current, ...rest } = local;
  if (current !== attempted) return { ...local };
  return previous === undefined ? rest : { ...rest, [attempted.targetId]: previous };
}

/** A blank overwrite for a role or member just added: everything as their roles say. */
export function blankOverwrite(targetId: string, targetType: Overwrite['targetType']): Overwrite {
  return { targetId, targetType, allow: '0', deny: '0' };
}

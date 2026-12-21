/**
 * A server channel's member list as it's painted (docs/08; the web's `ServerMembers` and the
 * phone's sheet): whoever sees the channel, grouped as in any community app. Pure: the caller
 * gives the members it has loaded, who sees the channel, the presences and how to compare names
 * in the reader's language.
 */
import type { GuildMember, GuildRole, PresenceStatus } from '@klang/shared';

export type MemberListRow =
  | {
      readonly kind: 'group';
      readonly key: string;
      readonly title: string;
      readonly count: number;
    }
  | {
      readonly kind: 'member';
      readonly key: string;
      readonly member: GuildMember;
      /** Offline: the avatar and the name dimmed. */
      readonly dimmed: boolean;
    };

/**
 * The status painted next to a person: their presence or, for a bot, none. A bot's presence
 * isn't shared with people yet (docs/12, "After": the presences), so a dot would always say
 * "offline" while the bot is answering. No dot at all, instead of a wrong one.
 */
export function shownPresence(
  user: {
    readonly id: string;
    readonly status: PresenceStatus;
    readonly bot?: boolean | undefined;
  },
  presenceOf: (user: { id: string; status: PresenceStatus }) => PresenceStatus,
): PresenceStatus | undefined {
  return user.bot === true ? undefined : presenceOf(user);
}

/**
 * The rows: first the hoisted roles (highest first), then the rest of the online ones and at
 * the end the offline ones, dimmed; each group by name. A bot has no presence of its own yet
 * (see `shownPresence`): it goes with the connected ones, never dimmed among the offline. Only
 * the members `sees` lets through (`whoSeesChannel`): the groups and their numbers count only
 * those.
 */
export function memberListRows({
  members,
  roles,
  sees,
  presenceOf,
  compare,
  titles,
}: {
  readonly members: Iterable<GuildMember>;
  readonly roles: readonly GuildRole[];
  readonly sees: (userId: string, roleIds: readonly string[]) => boolean;
  readonly presenceOf: (user: { id: string; status: PresenceStatus }) => PresenceStatus;
  /** Compares two names in the reader's language. */
  readonly compare: (a: string, b: string) => number;
  readonly titles: { readonly online: string; readonly offline: string };
}): MemberListRow[] {
  const hoisted = roles
    .filter((role) => role.hoist && !role.isEveryone)
    .sort((a, b) => b.position - a.position);

  const groups = new Map<string, GuildMember[]>();
  const online: GuildMember[] = [];
  const offline: GuildMember[] = [];

  for (const member of members) {
    if (!sees(member.user.id, member.roleIds)) continue;
    const status = member.user.bot === true ? 'online' : presenceOf(member.user);
    if (status === 'offline' || status === 'invisible') {
      offline.push(member);
      continue;
    }
    const role = hoisted.find((r) => member.roleIds.includes(r.id));
    if (role) groups.set(role.id, [...(groups.get(role.id) ?? []), member]);
    else online.push(member);
  }

  const name = (m: GuildMember) => m.nickname ?? m.user.displayName;
  const byName = (a: GuildMember, b: GuildMember) => compare(name(a), name(b));

  const result: MemberListRow[] = [];
  const block = (key: string, title: string, list: GuildMember[], dimmed: boolean) => {
    if (list.length === 0) return;
    result.push({ kind: 'group', key: `g:${key}`, title, count: list.length });
    for (const member of list.sort(byName)) {
      result.push({ kind: 'member', key: `m:${member.user.id}`, member, dimmed });
    }
  };

  for (const role of hoisted) block(role.id, role.name, groups.get(role.id) ?? [], false);
  block('online', titles.online, online, false);
  block('offline', titles.offline, offline, true);
  return result;
}

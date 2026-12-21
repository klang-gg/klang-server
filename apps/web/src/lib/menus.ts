/**
 * What shows in each right-click menu (docs/08, right-click menus): a person, a channel, a
 * category, a server. Only what can be done: a menu with options that can't be used is noise,
 * and the server decides again anyway. Pure functions, without React or
 * network, so they can be tested.
 */
import { Permission, has, type ServerChannel } from '@klang/shared';

function can(permissions: string | undefined, permission: bigint): boolean {
  return permissions !== undefined && has(BigInt(permissions), permission);
}

// A person's, a channel's, a category's and a server's entries are @klang/client's, shared with
// the phone's long-press menus (docs/19).
export {
  channelMenuEntries,
  hierarchyHeight,
  manageableRoles,
  serverMenuEntries,
  userMenuEntries,
  type ChannelMenuEntries,
  type ServerMenuEntries,
  type UserMenuEntries,
} from '@klang/client/menu-entries';

/**
 * The servers I can invite someone to from their menu or their profile ("Invite to server
 * ›"): those that have an entry channel where I can create invites, except those where I
 * already know they are. In the rail's order. Oneself, nobody.
 */
export function serversToInvite<S extends { readonly id: string }>({
  candidates,
  userId,
  myId,
  isMember,
}: {
  readonly candidates: readonly {
    readonly server: S;
    readonly channel: Pick<ServerChannel, 'id' | 'permissions'> | null;
  }[];
  readonly userId: string;
  readonly myId: string | undefined;
  readonly isMember: (serverId: string) => boolean;
}): { readonly server: S; readonly channelId: string }[] {
  if (myId === undefined || userId === myId) return [];
  return candidates.flatMap(({ server, channel }) =>
    channel !== null && can(channel.permissions, Permission.CREATE_INVITE) && !isMember(server.id)
      ? [{ server, channelId: channel.id }]
      : [],
  );
}

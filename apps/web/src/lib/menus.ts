/**
 * What shows in each right-click menu (docs/08, right-click menus): a person, a channel, a
 * category, a server. Only what can be done: a menu with options that can't be used is noise,
 * and the server decides again anyway. Pure functions, without React or
 * network, so they can be tested.
 */
import { Permission, has, type GuildRole, type Server, type ServerChannel } from '@klang/shared';

import type { FriendshipState } from './friendship.js';
import { canEditVoiceStatus, type ChannelVoice } from './voice-status.js';

function can(permissions: string | undefined, permission: bigint): boolean {
  return permissions !== undefined && has(BigInt(permissions), permission);
}

type ViewedServer = Pick<Server, 'ownerId' | 'permissions' | 'roles' | 'me'>;

/** Someone's height in the hierarchy: that of their highest role. The owner, above all. */
export function hierarchyHeight(
  server: Pick<Server, 'ownerId' | 'roles'>,
  userId: string | undefined,
  roleIds: readonly string[],
): number {
  if (userId !== undefined && server.ownerId === userId) return Number.POSITIVE_INFINITY;
  return server.roles
    .filter((role) => roleIds.includes(role.id))
    .reduce((highest, role) => Math.max(highest, role.position), 0);
}

/**
 * The roles I can give or take: with `MANAGE_ROLES`, those below mine (the owner, all of
 * them), without @everyone. The same as the API decides (`canManageRole`).
 */
export function manageableRoles(
  server: ViewedServer,
  myId: string | undefined,
): readonly GuildRole[] {
  const isOwner = myId !== undefined && server.ownerId === myId;
  if (!isOwner && !can(server.permissions, Permission.MANAGE_ROLES)) return [];
  const mine = hierarchyHeight(server, myId, server.me.roleIds);
  return (
    server.roles
      // A bot's managed role is never given to anyone (docs/04, "Bots").
      .filter(
        (role) => !role.isEveryone && role.applicationId === undefined && role.position < mine,
      )
      .sort((a, b) => b.position - a.position)
  );
}

export interface UserMenuEntries {
  /** Write to them by direct message. */
  readonly message: boolean;
  /** Put `@name` in the open conversation's composer. */
  readonly mention: boolean;
  readonly friendship: 'add' | 'accept' | 'cancel' | 'remove' | null;
  readonly block: 'block' | 'unblock' | null;
  readonly roles: readonly GuildRole[];
  readonly kick: boolean;
  readonly ban: boolean;
  /**
   * Time them out or remove the timeout (docs/04, timeouts): `MODERATE_MEMBERS`, above in
   * the hierarchy, and never an administrator (it wouldn't do anything to them).
   */
  readonly timeout: boolean;
  /**
   * Change their nickname in the server (docs/02, nicknames): yours with `CHANGE_NICKNAME`;
   * someone else's with `MANAGE_NICKNAMES` and above in the hierarchy, as the API decides
   * (`canChangeNickname`). The owner's, only the owner.
   */
  readonly nickname: boolean;
  /**
   * Transfer the server's ownership to them (docs/02, ownership transfer): only the
   * owner, to someone else inside with a registered account. The API decides it again.
   */
  readonly transferOwnership: boolean;
  readonly report: boolean;
}

/**
 * What I can do with a person. `inServer` only if the menu shows inside one (the member list,
 * a channel message), with their roles there (`null` if they're not a member, or it hasn't
 * arrived yet).
 */
export function userMenuEntries({
  myId,
  userId,
  friendship,
  canMention,
  inServer,
  isAnonymous = false,
  isBot = false,
}: {
  readonly myId: string | undefined;
  readonly userId: string;
  /** Whether that person's account is a guest's: a server can't go to them. */
  readonly isAnonymous?: boolean;
  /**
   * Whether it's a bot (docs/12, 11.4): it has no friends nor requests, and a server can't go
   * to it. It's blocked, moderated and reported like anyone.
   */
  readonly isBot?: boolean;
  readonly friendship: FriendshipState;
  readonly canMention: boolean;
  readonly inServer?: {
    readonly server: ViewedServer;
    readonly theirRoles: readonly string[] | null;
  };
}): UserMenuEntries {
  const isMe = myId === userId;
  const blocked = friendship === 'blocked';

  let roles: readonly GuildRole[] = [];
  let kick = false;
  let ban = false;
  let timeout = false;
  let nickname = false;
  let transferOwnership = false;
  if (inServer && !isMe) {
    const { server, theirRoles } = inServer;
    // Only those below are moderated (docs/04): the owner, never, and the owner, anyone.
    // Without knowing their roles (not a member, or they haven't arrived yet) it doesn't show.
    const moderatable =
      theirRoles !== null &&
      server.ownerId !== userId &&
      hierarchyHeight(server, userId, theirRoles) <
        hierarchyHeight(server, myId, server.me.roleIds);
    if (theirRoles !== null) roles = manageableRoles(server, myId);
    kick = moderatable && can(server.permissions, Permission.KICK_MEMBERS);
    ban = moderatable && can(server.permissions, Permission.BAN_MEMBERS);
    const isAdmin = server.roles.some(
      (role) =>
        (role.isEveryone || theirRoles?.includes(role.id) === true) &&
        can(role.permissions, Permission.ADMINISTRATOR),
    );
    timeout = moderatable && !isAdmin && can(server.permissions, Permission.MODERATE_MEMBERS);
    nickname = moderatable && can(server.permissions, Permission.MANAGE_NICKNAMES);
    transferOwnership =
      theirRoles !== null &&
      myId !== undefined &&
      server.ownerId === myId &&
      !isAnonymous &&
      !isBot;
  } else if (inServer && isMe) {
    // Your own roles are also handled from here, if you're allowed.
    if (inServer.theirRoles !== null) roles = manageableRoles(inServer.server, myId);
    nickname = can(inServer.server.permissions, Permission.CHANGE_NICKNAME);
  }

  return {
    message: !isMe && !blocked,
    mention: canMention,
    friendship:
      isMe || isBot
        ? null
        : friendship === 'none'
          ? 'add'
          : friendship === 'received'
            ? 'accept'
            : friendship === 'sent'
              ? 'cancel'
              : friendship === 'friends'
                ? 'remove'
                : null,
    block: isMe ? null : blocked ? 'unblock' : 'block',
    roles,
    kick,
    ban,
    timeout,
    nickname,
    transferOwnership,
    report: !isMe,
  };
}

export interface ChannelMenuEntries {
  /** Only in a voice one: its chat, without connecting (docs/05, text in voice channels). */
  readonly openChat: boolean;
  readonly markRead: boolean;
  /**
   * Mute it for you (docs/03, muting): those that have a conversation, text and voice, and,
   * since 0.0.24, a whole category (its channels go muted with it).
   */
  readonly mute: boolean;
  readonly invite: boolean;
  readonly copyLink: boolean;
  readonly edit: boolean;
  readonly createChannel: boolean;
  readonly delete: boolean;
  /**
   * Only in a voice one: set its status (if it has none) or change it (if it has one), with
   * the API's rule (docs/05, voice channel status). `null`, it can't.
   */
  readonly status: 'set' | 'change' | null;
}

/**
 * What can be done with a channel or a category. `unread`: whether it (or, in a category,
 * any inside) has something unread.
 */
export function channelMenuEntries({
  server,
  channel,
  unread,
  voice = null,
}: {
  readonly server: Pick<Server, 'permissions'>;
  readonly channel: Pick<ServerChannel, 'type' | 'permissions' | 'voiceStatus'>;
  readonly unread: boolean;
  /** In a voice one: whether I'm inside and how many people there are (for the status). */
  readonly voice?: ChannelVoice | null;
}): ChannelMenuEntries {
  const manages = can(server.permissions, Permission.MANAGE_CHANNELS);
  const isCategory = channel.type === 'category';
  return {
    // A voice channel also has chat: it's read, marked and linked like a text one.
    openChat: channel.type === 'voice',
    markRead: unread,
    mute: true,
    invite: !isCategory && can(channel.permissions, Permission.CREATE_INVITE),
    copyLink: !isCategory,
    edit: manages,
    createChannel: isCategory && manages,
    delete: manages,
    status:
      voice === null || !canEditVoiceStatus(channel, voice)
        ? null
        : channel.voiceStatus === undefined
          ? 'set'
          : 'change',
  };
}

export interface ServerMenuEntries {
  readonly markRead: boolean;
  readonly invite: boolean;
  readonly settings: boolean;
  /** See the stats (`VIEW_GUILD_INSIGHTS`, docs/04). */
  readonly stats: boolean;
  readonly createChannel: boolean;
  /** Change your nickname in it (`CHANGE_NICKNAME`, docs/02, nicknames). */
  readonly nickname: boolean;
  readonly leave: boolean;
  readonly report: boolean;
}

/** What can be done with a server from its icon on the rail. */
export function serverMenuEntries({
  server,
  myId,
  unread,
  entryChannel,
}: {
  readonly server: Pick<Server, 'ownerId' | 'permissions'>;
  readonly myId: string | undefined;
  readonly unread: boolean;
  readonly entryChannel: Pick<ServerChannel, 'permissions'> | null;
}): ServerMenuEntries {
  const isOwner = myId !== undefined && server.ownerId === myId;
  return {
    markRead: unread,
    invite: entryChannel !== null && can(entryChannel.permissions, Permission.CREATE_INVITE),
    settings: [
      Permission.MANAGE_GUILD,
      Permission.MANAGE_ROLES,
      Permission.MANAGE_CHANNELS,
      Permission.KICK_MEMBERS,
      Permission.BAN_MEMBERS,
      Permission.VIEW_AUDIT_LOG,
    ].some((permission) => can(server.permissions, permission)),
    createChannel: can(server.permissions, Permission.MANAGE_CHANNELS),
    stats: can(server.permissions, Permission.VIEW_GUILD_INSIGHTS),
    nickname: can(server.permissions, Permission.CHANGE_NICKNAME),
    // The owner can't leave: they'd first have to delete the server.
    leave: !isOwner,
    report: !isOwner,
  };
}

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

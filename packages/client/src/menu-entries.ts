/**
 * What shows in a person's, a channel's, a category's, a server's and a thread's menu (docs/08,
 * right-click menus; on the phone, the long-press menus): only what can be done. A menu with
 * options that can't be used is noise, and the server decides again anyway. Shared by the web and
 * the phone (docs/19); each app paints the entries it has. Pure, so it can be tested.
 */
import {
  Permission,
  canRenameThread,
  threadPermissions,
  voiceStatusDenial,
  type GuildRole,
  type Server,
  type ServerChannel,
  type Thread,
} from '@klang/shared';

import type { FriendshipState } from './friendship.js';
import { can } from './servers.js';

/**
 * What's needed from voice to decide whether someone can touch a channel's status: whether
 * they're inside (and whether a moderator has muted them) and how many people there are. For
 * `voiceStatusDenial` and `channelMenuEntries`.
 */
export interface ChannelVoice {
  readonly inside: { readonly mute: boolean } | null;
  readonly occupants: number;
}

/**
 * Whether I can open that channel's status field: set it (with someone inside) or, if it
 * already has one, change or remove it. The same rule as the API, which decides again.
 */
export function canEditVoiceStatus(
  channel: Pick<ServerChannel, 'type' | 'permissions' | 'voiceStatus'>,
  voice: ChannelVoice,
): boolean {
  if (channel.type !== 'voice') return false;
  return (
    voiceStatusDenial({
      permissions: BigInt(channel.permissions),
      voiceState: voice.inside,
      occupants: voice.occupants,
      clear: channel.voiceStatus !== undefined,
    }) === null
  );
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

// --- A thread ---------------------------------------------------------------------------------

export interface ThreadMenuEntries {
  /** `MANAGE_THREADS`, or whoever opened it while they can write in it (docs/04). */
  readonly rename: boolean;
  /** Lock or unlock it (`MANAGE_THREADS`). */
  readonly lock: boolean;
  /** Delete it (`MANAGE_THREADS`), after asking. */
  readonly delete: boolean;
}

/**
 * What can be done with a thread from its header (the web's panel, the phone's chat), besides
 * following it and copying its id, which everyone can. The permissions are its channel's: a
 * thread's come from them (docs/04, threads).
 */
export function threadMenuEntries({
  thread,
  channel,
  myId,
}: {
  readonly thread: Pick<Thread, 'locked' | 'ownerId'>;
  readonly channel: Pick<ServerChannel, 'permissions'>;
  readonly myId: string | undefined;
}): ThreadMenuEntries {
  const manages = can(channel.permissions, Permission.MANAGE_THREADS);
  const inThread = threadPermissions(BigInt(channel.permissions), thread);
  return {
    rename: canRenameThread(inThread, thread, myId ?? ''),
    lock: manages,
    delete: manages,
  };
}

// --- A person ---------------------------------------------------------------------------------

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
 * What I can do with a person: the web's right click on someone, the phone's long press.
 * `inServer` only if the menu shows inside one (the member list, a channel message), with their
 * roles there (`null` if they're not a member, or it hasn't arrived yet).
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

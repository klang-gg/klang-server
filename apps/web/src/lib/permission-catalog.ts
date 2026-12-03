/**
 * The permissions, explained.
 *
 * Each one with a name that says what it lets you do —"Kick members", not
 * "KICK_MEMBERS"— and a sentence with what granting it really means (docs/08: name things
 * the way the user understands them).
 *
 * Only the keys go here: the name and the explanation are in the `serverSettings`
 * namespace (`permissions.<key>.name` and `.explanation`, and each group's title in
 * `permissions.groups.<title>`), and they're translated when painting.
 */
import { Permission } from '@klang/shared';

export type PermissionKey =
  | 'viewChannels'
  | 'manageChannels'
  | 'manageRoles'
  | 'manageServer'
  | 'manageEmojis'
  | 'manageWebhooks'
  | 'viewStats'
  | 'viewAuditLog'
  | 'createInvites'
  | 'kickMembers'
  | 'banMembers'
  | 'timeoutMembers'
  | 'changeNickname'
  | 'manageNicknames'
  | 'manageMessages'
  | 'manageThreads'
  | 'sendMessages'
  | 'createThreads'
  | 'sendMessagesInThreads'
  | 'attachFiles'
  | 'addReactions'
  | 'pinMessages'
  | 'mentionEveryone'
  | 'useApplicationCommands'
  | 'connect'
  | 'speak'
  | 'video'
  | 'screenShare'
  | 'muteMembers'
  | 'moveMembers'
  | 'administrator';

export type PermissionGroupKey = 'general' | 'moderation' | 'text' | 'voice' | 'advanced';

export interface ExplainedPermission {
  readonly bit: bigint;
  /** `permissions.<key>.name` and `permissions.<key>.explanation` in `serverSettings`. */
  readonly key: PermissionKey;
  /**
   * Whether it makes sense in a channel (for the overwrites) and in which. The `text` ones
   * also apply in a voice one, which has chat (docs/04); the `voice` ones, only in voice ones;
   * the `textOnly` ones, only in text channels (and their categories): incoming webhooks, which
   * a voice channel's chat doesn't have (docs/02).
   */
  readonly channelScope: 'all' | 'text' | 'textOnly' | 'voice' | 'none';
}

export interface PermissionGroup {
  /** `permissions.groups.<title>` in `serverSettings`. */
  readonly title: PermissionGroupKey;
  readonly permissions: readonly ExplainedPermission[];
}

export const PERMISSION_CATALOG: readonly PermissionGroup[] = [
  {
    title: 'general',
    permissions: [
      { bit: Permission.VIEW_CHANNEL, key: 'viewChannels', channelScope: 'all' },
      { bit: Permission.MANAGE_CHANNELS, key: 'manageChannels', channelScope: 'all' },
      { bit: Permission.MANAGE_ROLES, key: 'manageRoles', channelScope: 'all' },
      { bit: Permission.MANAGE_GUILD, key: 'manageServer', channelScope: 'none' },
      { bit: Permission.MANAGE_GUILD_EXPRESSIONS, key: 'manageEmojis', channelScope: 'none' },
      { bit: Permission.MANAGE_WEBHOOKS, key: 'manageWebhooks', channelScope: 'textOnly' },
      { bit: Permission.VIEW_AUDIT_LOG, key: 'viewAuditLog', channelScope: 'none' },
      { bit: Permission.VIEW_GUILD_INSIGHTS, key: 'viewStats', channelScope: 'none' },
      { bit: Permission.CREATE_INVITE, key: 'createInvites', channelScope: 'all' },
      { bit: Permission.CHANGE_NICKNAME, key: 'changeNickname', channelScope: 'none' },
    ],
  },
  {
    title: 'moderation',
    permissions: [
      { bit: Permission.KICK_MEMBERS, key: 'kickMembers', channelScope: 'none' },
      { bit: Permission.BAN_MEMBERS, key: 'banMembers', channelScope: 'none' },
      { bit: Permission.MODERATE_MEMBERS, key: 'timeoutMembers', channelScope: 'none' },
      { bit: Permission.MANAGE_NICKNAMES, key: 'manageNicknames', channelScope: 'none' },
      { bit: Permission.MANAGE_MESSAGES, key: 'manageMessages', channelScope: 'text' },
      // Threads (Klang 0.0.24, docs/04): in text channels and in a voice one's chat.
      { bit: Permission.MANAGE_THREADS, key: 'manageThreads', channelScope: 'text' },
    ],
  },
  {
    title: 'text',
    permissions: [
      { bit: Permission.SEND_MESSAGES, key: 'sendMessages', channelScope: 'text' },
      { bit: Permission.CREATE_THREADS, key: 'createThreads', channelScope: 'text' },
      {
        bit: Permission.SEND_MESSAGES_IN_THREADS,
        key: 'sendMessagesInThreads',
        channelScope: 'text',
      },
      { bit: Permission.ATTACH_FILES, key: 'attachFiles', channelScope: 'text' },
      { bit: Permission.ADD_REACTIONS, key: 'addReactions', channelScope: 'text' },
      { bit: Permission.PIN_MESSAGES, key: 'pinMessages', channelScope: 'text' },
      { bit: Permission.MENTION_EVERYONE, key: 'mentionEveryone', channelScope: 'text' },
      // The bots' commands (Klang 0.0.26, docs/04): in text channels and in a voice one's chat.
      {
        bit: Permission.USE_APPLICATION_COMMANDS,
        key: 'useApplicationCommands',
        channelScope: 'text',
      },
    ],
  },
  {
    title: 'voice',
    permissions: [
      { bit: Permission.CONNECT, key: 'connect', channelScope: 'voice' },
      { bit: Permission.SPEAK, key: 'speak', channelScope: 'voice' },
      { bit: Permission.VIDEO, key: 'video', channelScope: 'voice' },
      { bit: Permission.SCREEN_SHARE, key: 'screenShare', channelScope: 'voice' },
      { bit: Permission.MUTE_MEMBERS, key: 'muteMembers', channelScope: 'voice' },
      { bit: Permission.MOVE_MEMBERS, key: 'moveMembers', channelScope: 'voice' },
    ],
  },
  {
    title: 'advanced',
    permissions: [{ bit: Permission.ADMINISTRATOR, key: 'administrator', channelScope: 'none' }],
  },
];

/** The ones that make sense in a channel of this type, for the overwrites editor. */
export function channelPermissionCatalog(type: 'text' | 'voice' | 'category'): PermissionGroup[] {
  return PERMISSION_CATALOG.map((group): PermissionGroup => ({
    ...group,
    permissions: group.permissions.filter(
      (permission) =>
        permission.channelScope === 'all' ||
        permission.channelScope === 'text' ||
        (permission.channelScope === 'textOnly' && type !== 'voice') ||
        (permission.channelScope === 'voice' && type !== 'text'),
    ),
  })).filter((group) => group.permissions.length > 0);
}

/**
 * How bots show in the app (Klang 0.0.25; docs/08, "The BOT tag"; docs/12, 11.4). Pure
 * functions, without React or network, so they can be tested.
 */
import { DiscordPermission, type PresenceStatus } from '@klang/shared';

import type { PermissionKey } from './permission-catalog.js';

/**
 * The presence painted on someone's avatar. A bot has none of a person's kind: its presence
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
 * A permission a bot can ask for, in Discord's bits (the install link speaks them, docs/04,
 * "Bots") and named with our words: the same name and explanation as in the role editor
 * (`serverSettings`, `permissions.<key>`). `stream` is Discord's one bit for camera and screen,
 * which are two of ours: it gets its own name (`developers`, `permissions.stream`).
 */
export interface BotPermissionOption {
  readonly key: PermissionKey | 'stream';
  readonly bit: bigint;
}

export interface BotPermissionGroup {
  /** `permissions.groups.<title>` in `serverSettings`. */
  readonly title: 'general' | 'text' | 'voice';
  readonly options: readonly BotPermissionOption[];
}

const D = DiscordPermission;

/**
 * What the portal's link generator offers and how the install screen names what's asked for:
 * the Discord bits that do something in Klang, grouped like the role editor (general, text and
 * voice; moderation and administrator go with the general ones). The ones without an
 * equivalent (`EMBED_LINKS`, `READ_MESSAGE_HISTORY`…) aren't offered: they grant nothing here.
 */
export const BOT_PERMISSION_GROUPS: readonly BotPermissionGroup[] = [
  {
    title: 'general',
    options: [
      { key: 'viewChannels', bit: D.VIEW_CHANNEL },
      { key: 'manageChannels', bit: D.MANAGE_CHANNELS },
      { key: 'manageRoles', bit: D.MANAGE_ROLES },
      { key: 'manageServer', bit: D.MANAGE_GUILD },
      { key: 'manageEmojis', bit: D.MANAGE_GUILD_EXPRESSIONS },
      { key: 'manageWebhooks', bit: D.MANAGE_WEBHOOKS },
      { key: 'viewAuditLog', bit: D.VIEW_AUDIT_LOG },
      { key: 'viewStats', bit: D.VIEW_GUILD_INSIGHTS },
      { key: 'createInvites', bit: D.CREATE_INSTANT_INVITE },
      { key: 'changeNickname', bit: D.CHANGE_NICKNAME },
      { key: 'manageNicknames', bit: D.MANAGE_NICKNAMES },
      { key: 'kickMembers', bit: D.KICK_MEMBERS },
      { key: 'banMembers', bit: D.BAN_MEMBERS },
      { key: 'timeoutMembers', bit: D.MODERATE_MEMBERS },
      { key: 'administrator', bit: D.ADMINISTRATOR },
    ],
  },
  {
    title: 'text',
    options: [
      { key: 'sendMessages', bit: D.SEND_MESSAGES },
      { key: 'sendMessagesInThreads', bit: D.SEND_MESSAGES_IN_THREADS },
      { key: 'createThreads', bit: D.CREATE_PUBLIC_THREADS },
      { key: 'manageMessages', bit: D.MANAGE_MESSAGES },
      { key: 'manageThreads', bit: D.MANAGE_THREADS },
      { key: 'attachFiles', bit: D.ATTACH_FILES },
      { key: 'addReactions', bit: D.ADD_REACTIONS },
      { key: 'pinMessages', bit: D.PIN_MESSAGES },
      { key: 'mentionEveryone', bit: D.MENTION_EVERYONE },
      { key: 'useApplicationCommands', bit: D.USE_APPLICATION_COMMANDS },
    ],
  },
  {
    title: 'voice',
    options: [
      { key: 'connect', bit: D.CONNECT },
      { key: 'speak', bit: D.SPEAK },
      { key: 'stream', bit: D.STREAM },
      { key: 'muteMembers', bit: D.MUTE_MEMBERS },
      { key: 'moveMembers', bit: D.MOVE_MEMBERS },
    ],
  },
];

/** Every bit the catalog names. */
const NAMED_BITS = BOT_PERMISSION_GROUPS.flatMap((group) => group.options).reduce(
  (all, option) => all | option.bit,
  0n,
);

/** A link's `permissions=` (decimal) as bits; what isn't a number counts as nothing. */
export function parseDiscordBits(raw: string | null | undefined): bigint {
  return raw != null && /^\d{1,20}$/.test(raw) ? BigInt(raw) : 0n;
}

/**
 * What the install screen shows of what's asked for: the groups with only the requested
 * permissions, and how many requested bits mean nothing in Klang (they're kept for the bot, and
 * grant nothing: docs/04).
 */
export function requestedPermissions(requested: bigint): {
  readonly groups: readonly BotPermissionGroup[];
  readonly withoutEquivalent: number;
} {
  const groups = BOT_PERMISSION_GROUPS.map((group) => ({
    ...group,
    options: group.options.filter((option) => (requested & option.bit) !== 0n),
  })).filter((group) => group.options.length > 0);
  let leftover = requested & ~NAMED_BITS;
  let withoutEquivalent = 0;
  while (leftover > 0n) {
    if ((leftover & 1n) === 1n) withoutEquivalent++;
    leftover >>= 1n;
  }
  return { groups, withoutEquivalent };
}

/**
 * What the installer ends up giving: what's ticked of what was asked, never what they can't
 * give (the API would answer 403 `4001`), and the bits without an equivalent as they came.
 */
export function permissionsToGrant(requested: bigint, ticked: bigint, grantable: bigint): bigint {
  return ((requested & ticked) | (requested & ~NAMED_BITS)) & grantable;
}

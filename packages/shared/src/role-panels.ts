/**
 * Role panels (docs/02, role panels, docs/04): a message with buttons, and pressing
 * one gives or removes that role yourself. What in Discord is done with bots ("reaction
 * roles"), built in.
 *
 * This feature **gives roles**, so the first thing is that nobody escalates privileges with
 * it. The rules live here, pure and with tests, and the API applies them on publishing **and
 * on every press** (someone may have given the role a dangerous permission afterwards):
 *
 * - the role isn't `@everyone`;
 * - it grants no permission from the closed list `PANEL_DANGEROUS_PERMISSIONS`, neither in
 *   the server nor in a channel overwrite (a "harmless" role with `MANAGE_ROLES` in a channel
 *   is as dangerous as another with it in the server);
 * - it stays below **all** the roles that moderate (`PANEL_MODERATION_PERMISSIONS`):
 *   otherwise, taking it would put anyone out of reach of whoever moderates them;
 * - whoever answers for the panel (whoever published it or last edited it) is still in the
 *   server, with `MANAGE_ROLES` and above that role. Without them, nobody gives it.
 */
import { z } from 'zod';

import {
  Permission,
  computePermissions,
  has,
  highestPosition,
  type GuildContext,
  type MemberContext,
  type PermissionName,
} from './permissions.js';
import { pollAnswerEmojiSchema } from './polls.js';
import { snowflakeSchema } from './user.js';

/**
 * What a panel never gives: everything about management and moderation. A **closed** and
 * explicit list: a new permission doesn't get in or out on its own, the test forces putting
 * it in one of the two lists.
 *
 * - Management: `ADMINISTRATOR`, `MANAGE_GUILD`, `MANAGE_ROLES`, `MANAGE_CHANNELS`,
 *   `MANAGE_GUILD_EXPRESSIONS`, `MANAGE_WEBHOOKS`, `MANAGE_NICKNAMES`, `VIEW_AUDIT_LOG` and
 *   `VIEW_GUILD_INSIGHTS` (seeing the log and the stats belongs to whoever manages).
 * - Moderation: `KICK_MEMBERS`, `BAN_MEMBERS`, `MODERATE_MEMBERS`, `MANAGE_MESSAGES`,
 *   `PIN_MESSAGES` (pinning leaves a notice and arranges everyone's things), `MANAGE_THREADS`
 *   (renaming, locking and deleting anyone's threads, 0.0.24), `MENTION_EVERYONE`
 *   (notifying the whole server), and the voice ones over others: `MUTE_MEMBERS`,
 *   `DEAFEN_MEMBERS`, `MOVE_MEMBERS` and `PRIORITY_SPEAKER` (it lowers the others' volume).
 */
export const PANEL_DANGEROUS_PERMISSIONS: readonly PermissionName[] = [
  'ADMINISTRATOR',
  'MANAGE_GUILD',
  'MANAGE_ROLES',
  'MANAGE_CHANNELS',
  'MANAGE_GUILD_EXPRESSIONS',
  'MANAGE_WEBHOOKS',
  'MANAGE_NICKNAMES',
  'VIEW_AUDIT_LOG',
  'VIEW_GUILD_INSIGHTS',
  'KICK_MEMBERS',
  'BAN_MEMBERS',
  'MODERATE_MEMBERS',
  'MANAGE_MESSAGES',
  'PIN_MESSAGES',
  'MANAGE_THREADS',
  'MENTION_EVERYONE',
  'MUTE_MEMBERS',
  'DEAFEN_MEMBERS',
  'MOVE_MEMBERS',
  'PRIORITY_SPEAKER',
];

/**
 * What a panel role can give: taking part (seeing, writing, opening threads and writing in them,
 * attaching, reacting, using the bots' commands (0.0.26), speaking, camera, screen share, inviting
 * and changing your nickname). It's what `@everyone` has by
 * default, and what a server opens to a role ("PC people see #pc").
 */
export const PANEL_SAFE_PERMISSIONS: readonly PermissionName[] = [
  'VIEW_CHANNEL',
  'SEND_MESSAGES',
  'CREATE_THREADS',
  'SEND_MESSAGES_IN_THREADS',
  'USE_APPLICATION_COMMANDS',
  'ATTACH_FILES',
  'ADD_REACTIONS',
  'CONNECT',
  'SPEAK',
  'VIDEO',
  'SCREEN_SHARE',
  'CREATE_INVITE',
  'CHANGE_NICKNAME',
];

/** The dangerous ones in a bitfield, to check them at once. */
export const PANEL_DANGEROUS_MASK: bigint = PANEL_DANGEROUS_PERMISSIONS.reduce(
  (mask, name) => mask | Permission[name],
  0n,
);

/**
 * The permissions a role **moderates someone** with: the hierarchy ones (kicking, banning,
 * timing out, changing their roles or nickname, muting, deafening or moving them in voice)
 * plus managing messages and `ADMINISTRATOR`. A panel role has to stay below **all** the
 * roles that grant any of them (in the server or in a channel overwrite): otherwise, taking it
 * from the panel would put anyone above whoever moderates them, out of their reach. It's
 * part of the dangerous ones (a panel role doesn't give them), and here they count for height.
 */
export const PANEL_MODERATION_PERMISSIONS: readonly PermissionName[] = [
  'ADMINISTRATOR',
  'KICK_MEMBERS',
  'BAN_MEMBERS',
  'MODERATE_MEMBERS',
  'MANAGE_ROLES',
  'MANAGE_NICKNAMES',
  'MANAGE_MESSAGES',
  'MUTE_MEMBERS',
  'DEAFEN_MEMBERS',
  'MOVE_MEMBERS',
];

export const PANEL_MODERATION_MASK: bigint = PANEL_MODERATION_PERMISSIONS.reduce(
  (mask, name) => mask | Permission[name],
  0n,
);

/**
 * The height a panel role has to stay below: the position of the lowest role that
 * moderates (`PANEL_MODERATION_PERMISSIONS`, in the server or in a channel), or infinity
 * if none moderates. With `@everyone` included, which also counts.
 */
export function moderationCeiling(roles: readonly Omit<PanelRole, 'id' | 'isEveryone'>[]): number {
  return roles.reduce(
    (ceiling, role) =>
      ((role.permissions | role.channelAllows) & PANEL_MODERATION_MASK) !== 0n
        ? Math.min(ceiling, role.position)
        : ceiling,
    Number.POSITIVE_INFINITY,
  );
}

/** Whether a bitfield carries any of the permissions a panel doesn't give. */
export function grantsDangerousPermissions(permissions: bigint): boolean {
  return (permissions & PANEL_DANGEROUS_MASK) !== 0n;
}

/**
 * Up to 25 buttons per panel: those of a Discord message (five rows of five), and what can
 * be read at a glance. More is a list, not a choice.
 */
export const ROLE_PANEL_MAX_OPTIONS = 25;
/**
 * Up to 25 panels per server. Each one is checked whole when painting the channel it's in
 * and on every press; a server with "Platform", "Region", "Notices", "Languages"… doesn't go
 * beyond a dozen, and the cap keeps the Settings list (which isn't paginated) from growing
 * forever.
 */
export const MAX_ROLE_PANELS = 25;
export const ROLE_PANEL_TITLE_MAX_LENGTH = 100;
export const ROLE_PANEL_DESCRIPTION_MAX_LENGTH = 1000;
/** A Discord button's. */
export const ROLE_PANEL_LABEL_MAX_LENGTH = 80;

/**
 * "Multiple": each button goes on its own. "Single": picking one removes the others of the
 * panel, like a region.
 */
export const rolePanelModeSchema = z.enum(['multiple', 'single']);
export type RolePanelMode = z.infer<typeof rolePanelModeSchema>;

/** A line of text: no line breaks or control characters (it's painted as text). */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const singleLineText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(NO_CONTROL, { message: 'That text has characters that can’t be displayed.' });

/**
 * An option as it's stored (`role_panels.options`): the role, its label (or `null`: the
 * role's name is read, and it changes if renamed) and its emoji.
 */
export const rolePanelOptionSchema = z.object({
  roleId: snowflakeSchema,
  label: z.string().nullable(),
  emoji: z.string().nullable(),
});
export type RolePanelOption = z.infer<typeof rolePanelOptionSchema>;
export const rolePanelOptionsSchema = z.array(rolePanelOptionSchema).max(ROLE_PANEL_MAX_OPTIONS);

/**
 * Why a button can't give its role (`details.reason` of `4041`, `reason` in the message, and
 * what the client shows): the role no longer exists, it's `@everyone`, it grants something
 * dangerous, it's at the height of some moderating role or above, or whoever answers for the
 * panel is gone, lacks `MANAGE_ROLES` or isn't above the role.
 */
export const UNAVAILABLE_OPTION_REASONS = [
  'role_deleted',
  'everyone',
  'dangerous',
  'above_moderation',
  'no_manager',
  'manager_lacks_permission',
  'above_manager',
] as const;
export type UnavailableOptionReason = (typeof UNAVAILABLE_OPTION_REASONS)[number];
export const unavailableOptionReasonSchema = z.enum(UNAVAILABLE_OPTION_REASONS);

/**
 * The panel in its message (`Message.rolePanel`), the same for everyone who sees it: which
 * button each one has is said by their role list, not the panel (no counters).
 *
 * `available` is computed by the API when reading it: `false` if that button can no longer
 * give its role (it shows disabled), and `reason` says why (`null` if available; optional: an
 * older API doesn't send it). On pressing everything is checked again, so it's a hint, not
 * the decision.
 */
export const rolePanelSchema = z.object({
  title: z.string(),
  description: z.string(),
  mode: rolePanelModeSchema,
  options: z.array(
    rolePanelOptionSchema.extend({
      available: z.boolean(),
      reason: unavailableOptionReasonSchema.nullable().optional(),
    }),
  ),
});
export type RolePanel = z.infer<typeof rolePanelSchema>;

/** A panel in Server settings › Role panels (`GET /guilds/:id/role-panels`). */
export const storedRolePanelSchema = rolePanelSchema.extend({
  messageId: snowflakeSchema,
  channelId: snowflakeSchema,
  /** Whoever answers for the panel: whoever published it or last edited it. */
  managedBy: snowflakeSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StoredRolePanel = z.infer<typeof storedRolePanelSchema>;

const inputOptionSchema = z.strictObject({
  roleId: snowflakeSchema,
  /** Without it (or empty), the role name's. */
  label: singleLineText(ROLE_PANEL_LABEL_MAX_LENGTH).nullable().optional(),
  /** Unicode or a server one (`name:id`); whether the server one can be used is decided by the API. */
  emoji: pollAnswerEmojiSchema.nullable().optional(),
});

const panelBody = {
  title: singleLineText(ROLE_PANEL_TITLE_MAX_LENGTH),
  /** Message Markdown, painted sanitised like any message. */
  description: z.string().trim().max(ROLE_PANEL_DESCRIPTION_MAX_LENGTH).default(''),
  mode: rolePanelModeSchema.default('multiple'),
  options: z
    .array(inputOptionSchema)
    .min(1)
    .max(ROLE_PANEL_MAX_OPTIONS)
    .refine((options) => new Set(options.map((o) => o.roleId)).size === options.length, {
      message: 'Each role can only be in a panel once.',
    }),
};

/** Publishing a panel (`POST /guilds/:id/role-panels`). */
export const createRolePanelSchema = z.strictObject({
  /** A text channel of the server where the publisher can write. */
  channelId: snowflakeSchema,
  ...panelBody,
});
export type CreateRolePanel = z.input<typeof createRolePanelSchema>;

/** Editing it (`PATCH`): everything except the channel, which is where its message is. */
export const updateRolePanelSchema = z.strictObject(panelBody);
export type UpdateRolePanel = z.input<typeof updateRolePanelSchema>;

/** Pressing a button (`POST /channels/:id/role-panels/:messageId/press`). */
export const pressRolePanelSchema = z.strictObject({ roleId: snowflakeSchema });

/** What the API answers on pressing: the roles you now have in the server. */
export const pressResponseSchema = z.object({
  roleIds: z.array(snowflakeSchema),
});
export type PressResponse = z.infer<typeof pressResponseSchema>;

/** A server role, with what's needed to decide whether a panel can give it. */
export interface PanelRole {
  readonly id: string;
  readonly permissions: bigint;
  readonly position: number;
  readonly isEveryone: boolean;
  /** The `allow`s of all of that role's channel overwrites, together. */
  readonly channelAllows: bigint;
}

/**
 * Whether a panel can give that role right now, and if not, why. `responsable` is whoever
 * answers for the panel (or whoever is publishing it), with their roles, or `null` if they're
 * no longer in the server. The order of the checks is the order of what people are told:
 * first the role's, then the responsible person's.
 */
export function unavailableReason(input: {
  readonly role: PanelRole | undefined;
  readonly responsible: MemberContext | null;
  readonly guild: GuildContext;
  /** `moderationCeiling` of all the server's roles. */
  readonly moderationCeiling: number;
  readonly now?: number | undefined;
}): UnavailableOptionReason | null {
  const role = input.role;
  const responsible = input.responsible;
  const guild = input.guild;
  if (role === undefined) return 'role_deleted';
  if (role.isEveryone || role.id === guild.everyoneRole.id) return 'everyone';
  if (grantsDangerousPermissions(role.permissions | role.channelAllows)) return 'dangerous';
  // Below every moderating role, strictly: a tie already means being out of its reach (the
  // hierarchy requires being above). Not even the owner skips it.
  if (role.position >= input.moderationCeiling) return 'above_moderation';
  if (guild.type !== 'server' || responsible === null) return 'no_manager';

  // The usual hierarchy (`canManageRole`): the owner, everything; the rest, with the
  // permission and strictly above. With the time so that someone timed out (who loses
  // `MANAGE_ROLES`) doesn't give anything while they are.
  if (guild.ownerId === responsible.userId) return null;
  const permissions = computePermissions({ member: responsible, guild, now: input.now });
  if (!has(permissions, Permission.MANAGE_ROLES)) return 'manager_lacks_permission';
  if (highestPosition(responsible, guild) <= role.position) return 'above_manager';
  return null;
}

/**
 * Whether someone can edit or delete an existing panel: with `MANAGE_ROLES` and above
 * **all** the roles it has now (the ones that still exist). Without this, a lower moderator
 * could remove or change a panel someone else set up with roles they couldn't give.
 */
export function canEditRolePanel(input: {
  readonly actor: MemberContext;
  readonly guild: GuildContext;
  readonly roles: readonly Pick<PanelRole, 'id' | 'position'>[];
  readonly now?: number | undefined;
}): boolean {
  const { actor, guild } = input;
  if (guild.type !== 'server') return false;
  if (guild.ownerId === actor.userId) return true;
  const permissions = computePermissions({ member: actor, guild, now: input.now });
  if (!has(permissions, Permission.MANAGE_ROLES)) return false;
  const highest = highestPosition(actor, guild);
  return input.roles.every((role) => highest > role.position);
}

/**
 * Which roles are added and which are removed on pressing a button. Only what the panel can
 * give counts (`disponibles`): a role that has become dangerous is neither added nor removed.
 *
 * - "Multiple": if you have it, it's removed; if not, it's added.
 * - "Single": if you have it, it's removed (you're left with none); if not, it's added and
 *   the panel's others you have are removed.
 */
export function pressChanges(input: {
  readonly mode: RolePanelMode;
  /** The panel's roles, in their order. */
  readonly options: readonly string[];
  readonly available: ReadonlySet<string>;
  /** The roles whoever presses has. */
  readonly held: ReadonlySet<string>;
  readonly pressed: string;
}): { readonly add: readonly string[]; readonly remove: readonly string[] } {
  const mode = input.mode;
  const options = input.options;
  const available = input.available;
  const held = input.held;
  const pressed = input.pressed;
  if (!options.includes(pressed) || !available.has(pressed)) return { add: [], remove: [] };
  if (held.has(pressed)) return { add: [], remove: [pressed] };
  if (mode === 'multiple') return { add: [pressed], remove: [] };
  return {
    add: [pressed],
    remove: options.filter((id) => id !== pressed && available.has(id) && held.has(id)),
  };
}

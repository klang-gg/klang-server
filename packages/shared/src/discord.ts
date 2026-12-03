/**
 * Importing a Discord server's structure from a **server template** (docs/00, Discord
 * import; docs/04, Discord permissions).
 *
 * This module is **pure**, like `permissions.ts`: it receives the template already read and
 * validated and returns what has to be created, without a database or network. That way the
 * whole translation (permissions, order, category inheritance, plan caps) is tested without
 * starting anything, and the API only sets the snowflakes and writes.
 *
 * What Discord sends **can't be trusted**: `discordTemplateSchema` validates the shape of
 * what's used and drops the rest, with size caps on everything.
 */
import { z } from 'zod';

import {
  Permission,
  computePermissions,
  has,
  type Overwrite,
  type PermissionName,
} from './permissions.js';
import {
  verificationLevelFromDiscord,
  verificationLevelSchema,
  type VerificationLevel,
} from './raid-protection.js';
import { guildNameSchema, normalizeChannelName } from './server.js';

// --- Discord's permissions ---

/**
 * Discord's bitfield, bit by bit (discord.com/developers/docs/topics/permissions). Bit 47
 * doesn't exist. None matches ours in value except `VIEW_GUILD_INSIGHTS` (19): that's why it's
 * translated and not copied (docs/12, 9.3).
 */
export const DiscordPermission = {
  CREATE_INSTANT_INVITE: 1n << 0n,
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  ADD_REACTIONS: 1n << 6n,
  VIEW_AUDIT_LOG: 1n << 7n,
  PRIORITY_SPEAKER: 1n << 8n,
  STREAM: 1n << 9n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  SEND_TTS_MESSAGES: 1n << 12n,
  MANAGE_MESSAGES: 1n << 13n,
  EMBED_LINKS: 1n << 14n,
  ATTACH_FILES: 1n << 15n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MENTION_EVERYONE: 1n << 17n,
  USE_EXTERNAL_EMOJIS: 1n << 18n,
  VIEW_GUILD_INSIGHTS: 1n << 19n,
  CONNECT: 1n << 20n,
  SPEAK: 1n << 21n,
  MUTE_MEMBERS: 1n << 22n,
  DEAFEN_MEMBERS: 1n << 23n,
  MOVE_MEMBERS: 1n << 24n,
  USE_VAD: 1n << 25n,
  CHANGE_NICKNAME: 1n << 26n,
  MANAGE_NICKNAMES: 1n << 27n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_WEBHOOKS: 1n << 29n,
  MANAGE_GUILD_EXPRESSIONS: 1n << 30n,
  USE_APPLICATION_COMMANDS: 1n << 31n,
  REQUEST_TO_SPEAK: 1n << 32n,
  MANAGE_EVENTS: 1n << 33n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  USE_EXTERNAL_STICKERS: 1n << 37n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  USE_EMBEDDED_ACTIVITIES: 1n << 39n,
  MODERATE_MEMBERS: 1n << 40n,
  VIEW_CREATOR_MONETIZATION_ANALYTICS: 1n << 41n,
  USE_SOUNDBOARD: 1n << 42n,
  CREATE_GUILD_EXPRESSIONS: 1n << 43n,
  CREATE_EVENTS: 1n << 44n,
  USE_EXTERNAL_SOUNDS: 1n << 45n,
  SEND_VOICE_MESSAGES: 1n << 46n,
  SET_VOICE_CHANNEL_STATUS: 1n << 48n,
  SEND_POLLS: 1n << 49n,
  USE_EXTERNAL_APPS: 1n << 50n,
  PIN_MESSAGES: 1n << 51n,
  BYPASS_SLOWMODE: 1n << 52n,
} as const;

export type DiscordPermissionName = keyof typeof DiscordPermission;

/**
 * Which Klang permissions each Discord one goes to. An empty list means "dropped": the feature
 * doesn't exist in Klang, or exists without its own permission. The same table, with the why
 * of each row, in docs/04 (Discord permissions); a test checks none is missing.
 *
 * - `STREAM` is camera **and** screen sharing in Discord; here they're two.
 * - `CREATE_GUILD_EXPRESSIONS` (uploading and touching **your own**) is dropped: ours,
 *   `MANAGE_GUILD_EXPRESSIONS`, lets you touch everyone's, and translating it would give too
 *   much.
 * - `READ_MESSAGE_HISTORY`, `EMBED_LINKS`, `USE_EXTERNAL_EMOJIS` and `USE_VAD` have no bit in
 *   Klang: what they do goes with `VIEW_CHANNEL`, `SEND_MESSAGES`, being in the emoji's server
 *   and `SPEAK`. Denying them in Discord can't be brought over.
 */
export const DISCORD_PERMISSION_MAP: Readonly<
  Record<DiscordPermissionName, readonly PermissionName[]>
> = {
  CREATE_INSTANT_INVITE: ['CREATE_INVITE'],
  KICK_MEMBERS: ['KICK_MEMBERS'],
  BAN_MEMBERS: ['BAN_MEMBERS'],
  ADMINISTRATOR: ['ADMINISTRATOR'],
  MANAGE_CHANNELS: ['MANAGE_CHANNELS'],
  MANAGE_GUILD: ['MANAGE_GUILD'],
  ADD_REACTIONS: ['ADD_REACTIONS'],
  VIEW_AUDIT_LOG: ['VIEW_AUDIT_LOG'],
  PRIORITY_SPEAKER: ['PRIORITY_SPEAKER'],
  STREAM: ['VIDEO', 'SCREEN_SHARE'],
  VIEW_CHANNEL: ['VIEW_CHANNEL'],
  SEND_MESSAGES: ['SEND_MESSAGES'],
  SEND_TTS_MESSAGES: [],
  MANAGE_MESSAGES: ['MANAGE_MESSAGES'],
  EMBED_LINKS: [],
  ATTACH_FILES: ['ATTACH_FILES'],
  READ_MESSAGE_HISTORY: [],
  MENTION_EVERYONE: ['MENTION_EVERYONE'],
  USE_EXTERNAL_EMOJIS: [],
  VIEW_GUILD_INSIGHTS: ['VIEW_GUILD_INSIGHTS'],
  CONNECT: ['CONNECT'],
  SPEAK: ['SPEAK'],
  MUTE_MEMBERS: ['MUTE_MEMBERS'],
  DEAFEN_MEMBERS: ['DEAFEN_MEMBERS'],
  MOVE_MEMBERS: ['MOVE_MEMBERS'],
  USE_VAD: [],
  CHANGE_NICKNAME: ['CHANGE_NICKNAME'],
  MANAGE_NICKNAMES: ['MANAGE_NICKNAMES'],
  MANAGE_ROLES: ['MANAGE_ROLES'],
  MANAGE_WEBHOOKS: ['MANAGE_WEBHOOKS'],
  MANAGE_GUILD_EXPRESSIONS: ['MANAGE_GUILD_EXPRESSIONS'],
  USE_APPLICATION_COMMANDS: ['USE_APPLICATION_COMMANDS'],
  REQUEST_TO_SPEAK: [],
  MANAGE_EVENTS: [],
  MANAGE_THREADS: ['MANAGE_THREADS'],
  CREATE_PUBLIC_THREADS: ['CREATE_THREADS'],
  CREATE_PRIVATE_THREADS: [],
  USE_EXTERNAL_STICKERS: [],
  SEND_MESSAGES_IN_THREADS: ['SEND_MESSAGES_IN_THREADS'],
  USE_EMBEDDED_ACTIVITIES: [],
  MODERATE_MEMBERS: ['MODERATE_MEMBERS'],
  VIEW_CREATOR_MONETIZATION_ANALYTICS: [],
  USE_SOUNDBOARD: [],
  CREATE_GUILD_EXPRESSIONS: [],
  CREATE_EVENTS: [],
  USE_EXTERNAL_SOUNDS: [],
  SEND_VOICE_MESSAGES: [],
  SET_VOICE_CHANNEL_STATUS: [],
  SEND_POLLS: [],
  USE_EXTERNAL_APPS: [],
  PIN_MESSAGES: ['PIN_MESSAGES'],
  BYPASS_SLOWMODE: [],
};

const DISCORD_NAMES = Object.keys(DiscordPermission) as DiscordPermissionName[];

/** The Discord bits that are brought over, together: the rest counts as "no equivalent". */
const TRANSLATED_BITS: bigint = DISCORD_NAMES.filter(
  (name) => DISCORD_PERMISSION_MAP[name].length > 0,
).reduce((all, name) => all | DiscordPermission[name], 0n);

export interface DiscordTranslationOptions {
  /**
   * Discord split pinning (`PIN_MESSAGES`) from `MANAGE_MESSAGES` in 2025, but older templates
   * keep the bits of back then: none carries bit 51. With this, in such a template whoever
   * managed messages pins, like our migration 0016 did (docs/04): nobody gains or loses
   * anything by importing it. `convertDiscordTemplate` decides it for the whole template.
   */
  readonly pinFollowsManageMessages?: boolean;
  /**
   * The same for using commands (Klang 0.0.26): a template that carries bit 31
   * (`USE_APPLICATION_COMMANDS`) nowhere is from before it existed, and there whoever writes
   * (`SEND_MESSAGES`) uses commands, in roles and overwrites, in allow and in deny. It's what our
   * migration 0074 did, and what bots read as bit 31 until then.
   */
  readonly commandsFollowSendMessages?: boolean;
}

/**
 * A Discord bitfield as Klang permissions. Each bit goes to its own ones in the table and those
 * without an equivalent are lost; a bit Discord didn't give never comes out.
 */
export function fromDiscordPermissions(
  discord: bigint,
  options: DiscordTranslationOptions = {},
): bigint {
  let klang = 0n;
  for (const name of DISCORD_NAMES) {
    if ((discord & DiscordPermission[name]) === 0n) continue;
    for (const target of DISCORD_PERMISSION_MAP[name]) klang |= Permission[target];
  }
  if (
    options.pinFollowsManageMessages === true &&
    (discord & DiscordPermission.MANAGE_MESSAGES) !== 0n
  ) {
    klang |= Permission.PIN_MESSAGES;
  }
  if (
    options.commandsFollowSendMessages === true &&
    (discord & DiscordPermission.SEND_MESSAGES) !== 0n
  ) {
    klang |= Permission.USE_APPLICATION_COMMANDS;
  }
  return klang;
}

/** The Discord permissions a bitfield carries that can't be brought over, by name. */
export function unsupportedDiscordPermissions(discord: bigint): DiscordPermissionName[] {
  const leftover = discord & ~TRANSLATED_BITS;
  return DISCORD_NAMES.filter((name) => (leftover & DiscordPermission[name]) !== 0n);
}

// --- The link ---

/** A template code: letters and digits (Discord's are 12 long), nothing else. */
export const DISCORD_TEMPLATE_CODE = /^[A-Za-z0-9]{4,32}$/;

const DISCORD_HOSTS = new Set([
  'discord.com',
  'www.discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
  'www.discordapp.com',
]);
const DISCORD_NEW_HOSTS = new Set(['discord.new', 'www.discord.new']);

/**
 * A template's code from what's pasted: `https://discord.new/CODE`, `discord.com/template/CODE`
 * (with or without `https://`), or the code alone. `null` if it's none of that. The API never
 * receives a URL: only the code, and it sets Discord's address itself (docs/09, no SSRF
 * possible).
 */
export function discordTemplateCode(text: string): string | null {
  const clean = text.trim();
  if (DISCORD_TEMPLATE_CODE.test(clean)) return clean;

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter((part) => part !== '');

  let code: string | undefined;
  if (DISCORD_NEW_HOSTS.has(host) && parts.length === 1) code = parts[0];
  if (
    DISCORD_HOSTS.has(host) &&
    parts.length === 2 &&
    (parts[0] === 'template' || parts[0] === 'templates')
  ) {
    code = parts[1];
  }
  return code !== undefined && DISCORD_TEMPLATE_CODE.test(code) ? code : null;
}

// --- What Discord sends ---

/** A template's ids are relative (0, 1, 2…), not snowflakes. */
const relativeId = z.number().int().min(0).max(1_000_000);

/** A Discord bitfield: it comes as a string of digits (and in very old templates, a number). */
const discordBits = z
  .union([z.string().regex(/^\d{1,20}$/), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)])
  .transform((value) => BigInt(value) & ((1n << 64n) - 1n));

const discordOverwriteSchema = z.object({
  id: relativeId,
  /** 0 = role, 1 = member (a template carries no members, but it's checked). */
  type: z.union([z.literal(0), z.literal(1), z.literal('role'), z.literal('member')]),
  allow: discordBits,
  deny: discordBits,
});

const discordRoleSchema = z.object({
  id: relativeId,
  name: z.string().max(200),
  permissions: discordBits,
  color: z.number().int().min(0).max(0xffffff).nullish(),
  hoist: z.boolean().nullish(),
  mentionable: z.boolean().nullish(),
});

const discordChannelSchema = z.object({
  id: relativeId,
  type: z.number().int().min(0).max(1000),
  name: z.string().max(200),
  position: z.number().int().min(-1_000_000).max(1_000_000).nullish(),
  topic: z.string().max(5000).nullish(),
  nsfw: z.boolean().nullish(),
  rate_limit_per_user: z.number().int().min(0).max(1_000_000).nullish(),
  parent_id: relativeId.nullish(),
  user_limit: z.number().int().min(0).max(1_000_000).nullish(),
  permission_overwrites: z.array(discordOverwriteSchema).max(1000).nullish(),
});

/** How many roles and channels are accepted from Discord, before cutting to our plan's. */
export const MAX_TEMPLATE_ROLES = 1000;
export const MAX_TEMPLATE_CHANNELS = 1500;

/**
 * A server template as Discord's `GET /guilds/templates/{code}` returns it, with only what's
 * used. What isn't here is dropped on validation.
 */
export const discordTemplateSchema = z.object({
  code: z.string().max(64),
  name: z.string().max(200),
  description: z.string().max(2000).nullish(),
  serialized_source_guild: z.object({
    name: z.string().max(200),
    /** 0 = all messages, 1 = only mentions. */
    default_message_notifications: z.number().int().nullish(),
    /**
     * 0 none, 1 verified email, 2 account older than 5 min, 3 member for more than 10 min,
     * 4 verified phone: translated with `verificationLevelFromDiscord` (docs/00).
     */
    verification_level: z.number().int().nullish(),
    system_channel_id: relativeId.nullish(),
    roles: z.array(discordRoleSchema).min(1).max(MAX_TEMPLATE_ROLES),
    channels: z.array(discordChannelSchema).max(MAX_TEMPLATE_CHANNELS),
  }),
});
export type DiscordTemplate = z.infer<typeof discordTemplateSchema>;
type DiscordChannel = DiscordTemplate['serialized_source_guild']['channels'][number];

// --- The translation ---

/** The Discord channel types we know. */
export const DiscordChannelType = {
  TEXT: 0,
  VOICE: 2,
  CATEGORY: 4,
  ANNOUNCEMENT: 5,
  STAGE: 13,
  DIRECTORY: 14,
  FORUM: 15,
  MEDIA: 16,
} as const;

/** Which Discord type a converted channel comes from. */
export type ConvertedFrom = 'announcement' | 'stage' | 'forum' | 'media';

/**
 * How each type is brought over. Announcements, forums and media ones become text (there are
 * no posts or threads here: the place to talk about the same thing stays); stages, voice. The
 * rest (directories, threads and whatever Discord comes up with) aren't brought over.
 */
const TYPE_CONVERSION: Readonly<
  Record<number, { type: 'text' | 'voice' | 'category'; convertedFrom: ConvertedFrom | null }>
> = {
  [DiscordChannelType.TEXT]: { type: 'text', convertedFrom: null },
  [DiscordChannelType.VOICE]: { type: 'voice', convertedFrom: null },
  [DiscordChannelType.CATEGORY]: { type: 'category', convertedFrom: null },
  [DiscordChannelType.ANNOUNCEMENT]: { type: 'text', convertedFrom: 'announcement' },
  [DiscordChannelType.STAGE]: { type: 'voice', convertedFrom: 'stage' },
  [DiscordChannelType.FORUM]: { type: 'text', convertedFrom: 'forum' },
  [DiscordChannelType.MEDIA]: { type: 'text', convertedFrom: 'media' },
};

/** In Discord, within each place the text ones go first and then the voice ones. */
const VOICE_TYPES = new Set<number>([DiscordChannelType.VOICE, DiscordChannelType.STAGE]);

export interface ImportedRole {
  /** The template's id, as a string: it links the overwrites. */
  readonly key: string;
  readonly name: string;
  readonly color: number;
  readonly hoist: boolean;
  readonly mentionable: boolean;
  readonly permissions: bigint;
  /** 1 the lowest one (`@everyone` is 0). */
  readonly position: number;
}

export interface ImportedOverwrite {
  /** The role's key (the `@everyone` one included). */
  readonly target: string;
  readonly allow: bigint;
  readonly deny: bigint;
}

export interface ImportedChannel {
  readonly key: string;
  readonly type: 'text' | 'voice' | 'category';
  readonly name: string;
  readonly topic: string | null;
  readonly nsfw: boolean;
  /** Slow mode, in seconds (0-21600). */
  readonly slowmode: number;
  /** Voice only: 1-99, or null without a limit. */
  readonly userLimit: number | null;
  /** Its category's key, or null at the top level. */
  readonly parentKey: string | null;
  /** Within its parent, from 0 (docs/02, `channels.position`). */
  readonly position: number;
  readonly convertedFrom: ConvertedFrom | null;
  readonly overwrites: readonly ImportedOverwrite[];
  /** Whether `@everyone` doesn't see it (with its category's inheritance). */
  readonly isPrivate: boolean;
  /**
   * Whether its permissions couldn't end up identical to Discord's and it stayed on the safe
   * side (nobody sees or does more than there; someone, something less). See `channelLayer`.
   */
  readonly approximate: boolean;
}

export interface SkippedChannel {
  readonly name: string;
  /** The Discord type. */
  readonly discordType: number;
  /** `tipo`: Klang doesn't have that channel type; `limite`: it doesn't fit in the plan. */
  readonly reason: 'type' | 'limit';
}

/** What's left out of an import plan. */
export interface SkippedImportItems {
  readonly channels: readonly SkippedChannel[];
  /** The roles that don't fit, top to bottom. */
  readonly roles: readonly string[];
  /** Overwrites for specific members: in a new server there's nobody to give them to. */
  readonly memberOverwrites: number;
}

export interface ImportPlan {
  readonly code: string;
  /** The template's name and description, to show them. */
  readonly template: { readonly name: string; readonly description: string | null };
  /** The source server's name, which is suggested for the new one. */
  readonly name: string;
  readonly notifications: 'all' | 'mentions';
  /**
   * The verification level it had in Discord, translated (docs/02, raid protection).
   * **It isn't applied**: the server is born without a level, so the community that moves can
   * get in and write as guests. It's said in the preview.
   */
  readonly verificationLevel: VerificationLevel;
  readonly everyone: { readonly key: string; readonly permissions: bigint };
  /** Bottom to top. */
  readonly roles: readonly ImportedRole[];
  /** In list order: each category followed by its channels. */
  readonly channels: readonly ImportedChannel[];
  readonly welcomeChannelKey: string | null;
  readonly skipped: SkippedImportItems;
  /** The Discord permissions the template carries that don't exist in Klang. */
  readonly unsupportedPermissions: readonly DiscordPermissionName[];
}

export interface ImportLimits {
  /** Channels of the new server's plan, categories included (`maxChannels`, docs/06). */
  readonly maxChannels: number;
  /** Roles in total, `@everyone` included (`MAX_ROLES_PER_GUILD`). */
  readonly maxRoles: number;
}

/** Control characters, which shouldn't come and are never stored. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * Discord mentions in a topic (`<#id>`, `<@id>`, `<@&id>`) carry real ids of the source
 * server, not of the template: here they're nothing. They become `#?` and `@?` (Discord shows
 * "#unknown"), instead of a twenty-digit number between angle brackets.
 */
export function stripDiscordMentions(topic: string): string {
  return topic.replace(/<#\d{1,20}>/g, '#?').replace(/<@[!&]?\d{1,20}>/g, '@?');
}

function cleanText(value: string, max: number): string {
  return value.replace(CONTROL, ' ').trim().slice(0, max).trim();
}

/** Whether two overwrite layers are equal: the same targets with the same bits. */
function sameLayers(a: ReadonlyMap<string, Overwrite>, b: ReadonlyMap<string, Overwrite>) {
  if (a.size !== b.size) return false;
  for (const [target, ow] of a) {
    const other = b.get(target);
    if (other?.allow !== ow.allow || other.deny !== ow.deny) return false;
  }
  return true;
}

/**
 * The overwrites a channel in a category carries in Klang so it's worth the same as in
 * Discord (docs/04, Discord permissions).
 *
 * In Discord a channel has **its own** overwrites and the category only copies them to it on
 * syncing; in Klang the channel inherits by layers (the category and then the channel). If the
 * channel was synced (the same as its category), it carries none: it inherits, and the result is
 * identical. Otherwise, just enough is added to cover the category's layer, bit by bit, in the
 * bits the category touches and the channel's `@everyone` doesn't set:
 *
 * - the channel's `@everyone` sets that bit to what the `@everyone` role gives (what there was
 *   in Discord before the overwrites for someone with no other roles);
 * - and each role that gives it by itself (if `@everyone` doesn't already) gets an allow for
 *   that bit. This only works if no role in the channel denies it (a role's allow beats the
 *   others' denies); if one denies it, it isn't added, and whoever had it through a role may
 *   end up without it in that channel: **it never gives more than Discord**, and the channel
 *   comes out `aproximado`.
 *
 * The tests compare it with Discord's algorithm (a single layer) in thousands of cases.
 */
export function channelLayer(
  category: ReadonlyMap<string, Overwrite>,
  channel: ReadonlyMap<string, Overwrite>,
  everyoneId: string,
  rolePermissions: ReadonlyMap<string, bigint>,
): { overwrites: Map<string, Overwrite>; exact: boolean } {
  if (sameLayers(category, channel)) return { overwrites: new Map(), exact: true };

  const result = new Map(channel);
  let categoryTouches = 0n;
  for (const ow of category.values()) categoryTouches |= ow.allow | ow.deny;

  const everyone = channel.get(everyoneId) ?? { allow: 0n, deny: 0n };
  const pending = categoryTouches & ~(everyone.allow | everyone.deny);
  if (pending === 0n) return { overwrites: result, exact: true };

  const base = rolePermissions.get(everyoneId) ?? 0n;
  result.set(everyoneId, {
    allow: everyone.allow | (pending & base),
    deny: everyone.deny | (pending & ~base),
  });

  let deniedByARole = 0n;
  for (const [target, ow] of channel) if (target !== everyoneId) deniedByARole |= ow.deny;

  let exact = true;
  for (const [role, permissions] of rolePermissions) {
    if (role === everyoneId || has(permissions, Permission.ADMINISTRATOR)) continue;
    // If @everyone already gives it, the @everyone overwrite above is enough for everyone.
    const gives = permissions & pending & ~base;
    if (gives === 0n) continue;
    if ((gives & deniedByARole) !== 0n) exact = false;
    const toAdd = gives & ~deniedByARole;
    if (toAdd === 0n) continue;
    const previous = result.get(role) ?? { allow: 0n, deny: 0n };
    result.set(role, { allow: previous.allow | toAdd, deny: previous.deny });
  }

  return { overwrites: result, exact };
}

function discordOrder(a: DiscordChannel, b: DiscordChannel): number {
  const voiceA = VOICE_TYPES.has(a.type) ? 1 : 0;
  const voiceB = VOICE_TYPES.has(b.type) ? 1 : 0;
  if (voiceA !== voiceB) return voiceA - voiceB;
  const position = (a.position ?? 0) - (b.position ?? 0);
  return position === 0 ? a.id - b.id : position;
}

/**
 * What's going to be created from a Discord template, already translated and cut to the plan's
 * caps. It doesn't generate ids: the keys are the template's.
 *
 * - **Roles**: in Discord they go bottom to top and the first one is `@everyone`, which becomes
 *   ours (only its permissions). If they don't fit, the **top** ones stay: the management
 *   ones, which are the ones that shape the server.
 * - **Channels**: in the order they're seen in Discord (loose ones on top; in each place, text
 *   before voice). If they don't fit, the first ones stay; a category never runs out of room
 *   while its channels do, because it goes before them.
 * - **Overwrites**: role ones, translated; those of a role that isn't created are lost; member
 *   ones aren't brought over. Those of a channel in a category go through `channelLayer`.
 */
export function convertDiscordTemplate(
  template: DiscordTemplate,
  limits: ImportLimits,
): ImportPlan {
  const source = template.serialized_source_guild;

  // A template from before Discord split pinning doesn't carry bit 51 anywhere, and one from
  // before commands doesn't carry bit 31.
  const carries = (bit: bigint): boolean =>
    source.roles.some((role) => (role.permissions & bit) !== 0n) ||
    source.channels.some((channel) =>
      (channel.permission_overwrites ?? []).some((ow) => ((ow.allow | ow.deny) & bit) !== 0n),
    );
  const options: DiscordTranslationOptions = {
    pinFollowsManageMessages: !carries(DiscordPermission.PIN_MESSAGES),
    commandsFollowSendMessages: !carries(DiscordPermission.USE_APPLICATION_COMMANDS),
  };
  let unsupported = 0n;
  const translate = (bits: bigint): bigint => {
    unsupported |= bits & ~TRANSLATED_BITS;
    return fromDiscordPermissions(bits, options);
  };

  // --- Roles ---
  const discordEveryone = source.roles.find((role) => role.id === 0) ?? source.roles[0];
  if (!discordEveryone) throw new Error('A template always brings the @everyone role.');
  const everyoneKey = String(discordEveryone.id);
  const everyonePermissions = translate(discordEveryone.permissions);

  const rest = source.roles.filter((role) => role !== discordEveryone);
  const fit = Math.max(0, limits.maxRoles - 1);
  const keptRoles = rest.slice(Math.max(0, rest.length - fit));
  const skippedRoles = rest.slice(0, Math.max(0, rest.length - fit)).reverse();

  const roles: ImportedRole[] = keptRoles.map((role, index): ImportedRole => ({
    key: String(role.id),
    name: cleanText(role.name, 100) || 'role',
    color: role.color ?? 0,
    hoist: role.hoist ?? false,
    mentionable: role.mentionable ?? false,
    permissions: translate(role.permissions),
    position: index + 1,
  }));
  const rolePermissions = new Map<string, bigint>([[everyoneKey, everyonePermissions]]);
  for (const role of roles) rolePermissions.set(role.key, role.permissions);

  // --- Channels: what's brought over and in what order ---
  const skippedChannels: SkippedChannel[] = [];
  const importable = source.channels.filter((channel) => {
    if (TYPE_CONVERSION[channel.type] !== undefined) return true;
    skippedChannels.push({
      name: cleanText(channel.name, 100),
      discordType: channel.type,
      reason: 'type',
    });
    return false;
  });
  const categories = importable
    .filter((channel) => channel.type === DiscordChannelType.CATEGORY)
    .sort(discordOrder);
  const categoryIds = new Set(categories.map((channel) => channel.id));
  const parentOf = (channel: DiscordChannel): number | null =>
    channel.parent_id != null && categoryIds.has(channel.parent_id) ? channel.parent_id : null;
  const nonCategories = importable.filter(
    (channel) => channel.type !== DiscordChannelType.CATEGORY,
  );
  const inOrder: DiscordChannel[] = [
    ...nonCategories.filter((channel) => parentOf(channel) === null).sort(discordOrder),
  ];
  for (const category of categories) {
    inOrder.push(
      category,
      ...nonCategories.filter((channel) => parentOf(channel) === category.id).sort(discordOrder),
    );
  }
  const kept = inOrder.slice(0, Math.max(0, limits.maxChannels));
  for (const channel of inOrder.slice(kept.length)) {
    skippedChannels.push({
      name: cleanText(channel.name, 100),
      discordType: channel.type,
      reason: 'limit',
    });
  }

  // --- Overwrites, already translated and only for roles that exist ---
  let memberOverwrites = 0;
  const layerOf = (channel: DiscordChannel): Map<string, Overwrite> => {
    const layer = new Map<string, Overwrite>();
    for (const ow of channel.permission_overwrites ?? []) {
      if (ow.type === 1 || ow.type === 'member') {
        memberOverwrites++;
        continue;
      }
      const target = String(ow.id);
      if (!rolePermissions.has(target)) continue;
      const allow = translate(ow.allow);
      const deny = translate(ow.deny) & ~allow;
      if (allow === 0n && deny === 0n) continue;
      layer.set(target, { allow, deny });
    }
    return layer;
  };
  const layers = new Map(kept.map((channel) => [channel.id, layerOf(channel)]));

  const everyoneRole = { id: everyoneKey, permissions: everyonePermissions, position: 0 };
  const positions = new Map<number | null, number>();
  const channels: ImportedChannel[] = kept.map((channel): ImportedChannel => {
    const conversion = TYPE_CONVERSION[channel.type];
    if (!conversion) throw new Error('A channel that is not imported never gets here.');
    const parent = conversion.type === 'category' ? null : parentOf(channel);
    const position = positions.get(parent) ?? 0;
    positions.set(parent, position + 1);

    const own = layers.get(channel.id) ?? new Map<string, Overwrite>();
    const fromCategory = parent === null ? undefined : layers.get(parent);
    const layer: ReturnType<typeof channelLayer> =
      fromCategory === undefined
        ? { overwrites: own, exact: true }
        : channelLayer(fromCategory, own, everyoneKey, rolePermissions);
    const overwrites = layer.overwrites;

    const isPrivate = !has(
      computePermissions({
        member: { userId: '-', roles: [] },
        guild: { type: 'server', ownerId: null, everyoneRole },
        channel: { overwrites, parentOverwrites: fromCategory },
      }),
      Permission.VIEW_CHANNEL,
    );

    const name =
      cleanText(channel.name, 100) || (conversion.type === 'text' ? 'general' : 'Channel');
    const topic = cleanText(stripDiscordMentions(channel.topic ?? ''), 1024);
    return {
      key: String(channel.id),
      type: conversion.type,
      name: normalizeChannelName(name, conversion.type),
      topic: conversion.type === 'category' || topic === '' ? null : topic,
      nsfw: conversion.type !== 'category' && (channel.nsfw ?? false),
      slowmode:
        conversion.type === 'category' ? 0 : Math.min(21_600, channel.rate_limit_per_user ?? 0),
      userLimit:
        conversion.type === 'voice' && (channel.user_limit ?? 0) > 0
          ? Math.min(99, channel.user_limit ?? 0)
          : null,
      parentKey: parent === null ? null : String(parent),
      position,
      convertedFrom: conversion.convertedFrom,
      overwrites: [...overwrites].map(([target, ow]): ImportedOverwrite => ({
        target,
        ...ow,
      })),
      isPrivate,
      approximate: !layer.exact,
    };
  });

  const welcome =
    channels.find(
      (channel) => channel.type === 'text' && channel.key === String(source.system_channel_id),
    ) ?? channels.find((channel) => channel.type === 'text');

  return {
    code: template.code,
    template: {
      name: cleanText(template.name, 100),
      description: cleanText(template.description ?? '', 300) || null,
    },
    // A server name has two letters at least (`guildNameSchema`).
    name:
      [cleanText(source.name, 100), cleanText(template.name, 100)].find((n) => n.length >= 2) ??
      'Discord',
    notifications: source.default_message_notifications === 1 ? 'mentions' : 'all',
    verificationLevel: verificationLevelFromDiscord(source.verification_level),
    everyone: { key: everyoneKey, permissions: everyonePermissions },
    roles,
    channels,
    welcomeChannelKey: welcome?.key ?? null,
    skipped: {
      channels: skippedChannels,
      roles: skippedRoles.map((role) => cleanText(role.name, 100)),
      memberOverwrites,
    },
    unsupportedPermissions: DISCORD_NAMES.filter(
      (name) => (unsupported & DiscordPermission[name]) !== 0n,
    ),
  };
}

// --- The preview that travels to the client ---

export const importPreviewSchema = z.object({
  code: z.string(),
  /** The template's in Discord (not the server's). */
  templateName: z.string(),
  templateDescription: z.string().nullable(),
  /** The source server's name: the suggested one. */
  name: z.string(),
  /** Top to bottom, without `@everyone`. */
  roles: z.array(
    z.object({
      name: z.string(),
      color: z.number().int(),
      hoist: z.boolean(),
      admin: z.boolean(),
    }),
  ),
  channels: z.array(
    z.object({
      key: z.string(),
      type: z.enum(['text', 'voice', 'category']),
      name: z.string(),
      parentKey: z.string().nullable(),
      convertedFrom: z.enum(['announcement', 'stage', 'forum', 'media']).nullable(),
      nsfw: z.boolean(),
      slowmode: z.number().int(),
      private: z.boolean(),
      approximate: z.boolean(),
    }),
  ),
  skipped: z.object({
    channels: z.array(
      z.object({
        name: z.string(),
        discordType: z.number().int(),
        reason: z.enum(['type', 'limit']),
      }),
    ),
    roles: z.array(z.string()),
    memberOverwrites: z.number().int(),
  }),
  unsupportedPermissions: z.array(z.string()),
  limits: z.object({ maxChannels: z.number().int(), maxRoles: z.number().int() }),
  /**
   * The verification level it had in Discord, translated (docs/02, raid protection):
   * it isn't applied, it's said so it can be raised by hand if wanted. Optional: an older API
   * doesn't send it.
   */
  discordVerificationLevel: verificationLevelSchema.optional(),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;

export function importPreview(plan: ImportPlan, limits: ImportLimits): ImportPreview {
  return {
    code: plan.code,
    templateName: plan.template.name,
    templateDescription: plan.template.description,
    name: plan.name,
    roles: [...plan.roles].reverse().map((role) => ({
      name: role.name,
      color: role.color,
      hoist: role.hoist,
      admin: has(role.permissions, Permission.ADMINISTRATOR),
    })),
    channels: plan.channels.map((channel) => ({
      key: channel.key,
      type: channel.type,
      name: channel.name,
      parentKey: channel.parentKey,
      convertedFrom: channel.convertedFrom,
      nsfw: channel.nsfw,
      slowmode: channel.slowmode,
      private: channel.isPrivate,
      approximate: channel.approximate,
    })),
    skipped: {
      channels: plan.skipped.channels.map((channel) => ({
        name: channel.name,
        discordType: channel.discordType,
        reason: channel.reason,
      })),
      roles: [...plan.skipped.roles],
      memberOverwrites: plan.skipped.memberOverwrites,
    },
    unsupportedPermissions: [...plan.unsupportedPermissions],
    limits: { maxChannels: limits.maxChannels, maxRoles: limits.maxRoles },
    discordVerificationLevel: plan.verificationLevel,
  };
}

/** Creating the imported server: the name (the Discord one's, changed if wanted). */
export const importFromDiscordSchema = z.object({ name: guildNameSchema });
export type ImportFromDiscordInput = z.infer<typeof importFromDiscordSchema>;

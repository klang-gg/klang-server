/**
 * The bots' commands, as Klang sees them (Klang 0.0.26; docs/02, `application_commands`; docs/12,
 * 6 and 12.4): **the contract** of the internal API the web uses to list and use them.
 *
 * - The numbers are Discord's (command types, option types, contexts): the stored options keep
 *   them, so the compatible layer (`@klang/bot-api`, `commands.ts`) translates nothing but the
 *   names of the keys (`snake_case` there, `camelCase` here).
 * - What's stored (`application_commands.options`, jsonb) is `CommandOption[]`, validated by the
 *   compatible layer when a bot registers it. The localizations keep **Discord's locale keys**,
 *   all of them, so a bot reads back what it wrote; a person sees the ones that map to one of our
 *   10 languages (`DISCORD_LOCALES_OF`).
 * - What a person gets for a channel (`GET /api/v1/channels/:id/commands`) is
 *   `ChannelCommands`: the commands already **localized** to their language by the server (the
 *   client doesn't carry 32 locales per command), with the canonical `name` the bot knows.
 * - Using one (`POST /api/v1/interactions`) sends `CreateInteractionInput`: the command, its
 *   version, the channel and the typed values. `validateCommandValues` checks them against the
 *   command, the same on the web (before sending) and on the API (always, against the stored one).
 *
 * Ids are **internal** snowflakes, as everywhere in `/api/v1`. Pure: no network, no database.
 */
import { z } from 'zod';

import { COMPONENT_LIMITS, customIdSchema, SELECT_COMPONENT_TYPES } from './components.js';
import { type Language } from './languages.js';
import { MODAL_LIMITS, modalSubmitFieldSchema } from './modals.js';
import { Permission, has } from './permissions.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

// --- The numbers (Discord's) ------------------------------------------------------------------

/** `application_commands.type`. Discord's `PRIMARY_ENTRY_POINT` (4, Activities) doesn't apply. */
export const CommandType = {
  /** A slash command: `/name options`, from the composer. */
  CHAT_INPUT: 1,
  /** Right click on a person › Apps. */
  USER: 2,
  /** Right click on a message › Apps. */
  MESSAGE: 3,
} as const;
export type CommandTypeValue = (typeof CommandType)[keyof typeof CommandType];
export const commandTypeSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

/** The types of a command's options (docs/12, 6.1). */
export const CommandOptionType = {
  SUB_COMMAND: 1,
  SUB_COMMAND_GROUP: 2,
  STRING: 3,
  /** An integer between -2^53 and 2^53. */
  INTEGER: 4,
  BOOLEAN: 5,
  USER: 6,
  /** With `channelTypes`, only those. */
  CHANNEL: 7,
  ROLE: 8,
  /** A person or a role. */
  MENTIONABLE: 9,
  /** A double, between -2^53 and 2^53. */
  NUMBER: 10,
  /** A file. Registered and kept, but **not usable until 0.0.27** (with the attachments). */
  ATTACHMENT: 11,
} as const;
export type CommandOptionTypeValue = (typeof CommandOptionType)[keyof typeof CommandOptionType];
export const commandOptionTypeSchema = z.int().min(1).max(11);

/**
 * Where a command can be used (`application_commands.contexts`). Klang 0.0.26 has the first two;
 * `PRIVATE_CHANNEL` (groups and other DMs, user-installed apps) is stored if a bot sends it, and
 * means nothing yet (phase F).
 */
export const CommandContext = {
  GUILD: 0,
  BOT_DM: 1,
  PRIVATE_CHANNEL: 2,
} as const;

/** The contexts of a command whose `contexts` is `NULL`: Discord's default for a server app. */
export const DEFAULT_COMMAND_CONTEXTS: readonly number[] = [
  CommandContext.GUILD,
  CommandContext.BOT_DM,
];

/**
 * Discord's channel types a CHANNEL option can name in `channelTypes`. Klang's channels go out as
 * these (the same table as `@klang/bot-api`'s `toApiChannelType`): a text channel is 0, a voice
 * one 2, a category 4 and a thread 11. The rest (announcements, forums, stages, private threads)
 * don't exist in Klang: an option limited to them matches nothing here.
 */
export const COMMAND_CHANNEL_TYPE: Readonly<
  Record<'text' | 'voice' | 'category' | 'thread', number>
> = { text: 0, voice: 2, category: 4, thread: 11 };

// --- Limits (Discord's: docs/12, 6.1) ---------------------------------------------------------

export const COMMAND_LIMITS = {
  /** Slash commands per scope (global, or each server) and application. */
  chatInputPerScope: 100,
  /** User commands per scope. */
  userPerScope: 15,
  /** Message commands per scope. */
  messagePerScope: 15,
  /** Commands created per server and day (the `PUT` that only replaces doesn't count). */
  createsPerGuildPerDay: 200,
  nameLength: 32,
  descriptionLength: 100,
  /** Options of a command, of a subcommand, and subcommands of a group. */
  options: 25,
  choices: 25,
  choiceNameLength: 100,
  /** A STRING choice's value. */
  choiceValueLength: 100,
  /** A STRING value, and the most `minLength`/`maxLength` can say. */
  stringLength: 6000,
  /** Every name, description and choice of a command (all its locales), together. */
  totalLength: 8000,
  /** Per-command permission overwrites (`application_command_permissions`) per command. */
  permissionsPerCommand: 100,
} as const;

/** INTEGER and NUMBER values and bounds stay within ±2^53, like Discord. */
export const COMMAND_NUMBER_LIMIT = 2 ** 53;

/**
 * A command's or an option's name: lowercase letters (of any script), digits, `-` and `_`, up to
 * 32. The letters with a lowercase form must be lowercase (`isCommandNameLowercase`). User and
 * message commands are free text of 1-32 characters instead (`Report user`).
 */
export const COMMAND_NAME_PATTERN = /^[-_\p{L}\p{N}\p{sc=Deva}\p{sc=Thai}]{1,32}$/u;

export function isCommandNameLowercase(name: string): boolean {
  return name === name.toLowerCase();
}

// --- Discord's locales and our 10 languages ---------------------------------------------------

/**
 * Every locale Discord accepts in `name_localizations` and `description_localizations` (32).
 * A command can carry any of them: a bot reads back what it wrote. Unknown keys are refused,
 * as Discord does (50035).
 */
export const DISCORD_LOCALES = [
  'id',
  'da',
  'de',
  'en-GB',
  'en-US',
  'es-ES',
  'es-419',
  'fr',
  'hr',
  'it',
  'lt',
  'hu',
  'nl',
  'no',
  'pl',
  'pt-BR',
  'ro',
  'fi',
  'sv-SE',
  'vi',
  'tr',
  'cs',
  'el',
  'bg',
  'ru',
  'uk',
  'hi',
  'th',
  'zh-CN',
  'ja',
  'zh-TW',
  'ko',
] as const;
export type DiscordLocale = (typeof DISCORD_LOCALES)[number];
export const discordLocaleSchema = z.enum(DISCORD_LOCALES);

/**
 * Which Discord locales each of our languages reads, in order of preference. Spanish reads Spain's
 * and then Latin America's; English, the US's and then Britain's. The other 21 locales (Korean,
 * Dutch, Chinese…) map to none of ours: they're kept for the bot and never shown.
 */
export const DISCORD_LOCALES_OF: Readonly<Record<Language, readonly DiscordLocale[]>> = {
  es: ['es-ES', 'es-419'],
  en: ['en-US', 'en-GB'],
  'pt-BR': ['pt-BR'],
  fr: ['fr'],
  de: ['de'],
  it: ['it'],
  ru: ['ru'],
  ja: ['ja'],
  tr: ['tr'],
  pl: ['pl'],
};

/** The Discord locale a person of each language goes out with (an interaction's `locale`). */
export function discordLocaleOf(language: Language): DiscordLocale {
  return DISCORD_LOCALES_OF[language][0] ?? 'en-US';
}

/** A name's or a description's translations, by Discord locale. */
export type Localizations = Partial<Record<DiscordLocale, string>>;

/**
 * The text a person of `language` reads: the first translation their language maps to, or the
 * default (the one the bot wrote without a locale).
 */
export function localized(
  base: string,
  localizations: Localizations | null | undefined,
  language: Language,
): string {
  if (localizations == null) return base;
  for (const locale of DISCORD_LOCALES_OF[language]) {
    const text = localizations[locale];
    if (text !== undefined && text !== '') return text;
  }
  return base;
}

// --- What's stored ---------------------------------------------------------------------------

/** A choice of a STRING, INTEGER or NUMBER option. */
export interface CommandChoice {
  readonly name: string;
  readonly nameLocalizations?: Localizations | null | undefined;
  readonly value: string | number;
}

/**
 * An option as `application_commands.options` keeps it: Discord's option with its keys in
 * camelCase, already validated by `@klang/bot-api` (types, lengths, nesting). Only the fields of
 * its type are present.
 */
export interface CommandOption {
  readonly type: number;
  readonly name: string;
  readonly nameLocalizations?: Localizations | null | undefined;
  readonly description: string;
  readonly descriptionLocalizations?: Localizations | null | undefined;
  readonly required?: boolean | undefined;
  readonly choices?: readonly CommandChoice[] | undefined;
  /** Only in SUB_COMMAND and SUB_COMMAND_GROUP. */
  readonly options?: readonly CommandOption[] | undefined;
  /** Only in CHANNEL: Discord's channel types (`COMMAND_CHANNEL_TYPE`). */
  readonly channelTypes?: readonly number[] | undefined;
  /** INTEGER and NUMBER. */
  readonly minValue?: number | undefined;
  readonly maxValue?: number | undefined;
  /** STRING. */
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  /** STRING, INTEGER and NUMBER without `choices`. */
  readonly autocomplete?: boolean | undefined;
}

/**
 * A stored command, as the API reads it from `application_commands` (ids as strings), for
 * `toChannelCommand` and `validateCommandValues`.
 */
export interface StoredCommand {
  readonly id: string;
  readonly applicationId: string;
  /** `null`: global. */
  readonly guildId: string | null;
  readonly type: number;
  readonly name: string;
  readonly nameLocalizations: Localizations | null;
  readonly description: string;
  readonly descriptionLocalizations: Localizations | null;
  readonly options: readonly CommandOption[];
  /** In Klang's bits (docs/04); `null`: everyone; `0`: only administrators. */
  readonly defaultMemberPermissions: bigint | null;
  /** `null`: `DEFAULT_COMMAND_CONTEXTS`. */
  readonly contexts: readonly number[] | null;
  readonly nsfw: boolean;
  /** A snowflake, new on every change. */
  readonly version: string;
}

// --- Who can use it (the command's own requirement) --------------------------------------------

/**
 * Whether someone's permissions **in that channel** meet a command's `default_member_permissions`
 * (docs/12, 6.1): `null` is everyone, `0` only administrators (and the owner, whose permissions
 * are all of them), and anything else needs **every** bit. `ADMINISTRATOR` always meets it. It's
 * one of the checks, not all: `USE_APPLICATION_COMMANDS` and the per-command permissions of
 * Integrations go apart (docs/04, "Comandos de apps").
 */
export function meetsDefaultMemberPermissions(
  required: bigint | null,
  permissions: bigint,
): boolean {
  if (required === null) return true;
  if (has(permissions, Permission.ADMINISTRATOR)) return true;
  if (required === 0n) return false;
  return has(permissions, required);
}

/** Whether a command can be used in that kind of place (`contexts`). */
export function commandAllowedIn(
  contexts: readonly number[] | null,
  place: 'guild' | 'bot_dm',
): boolean {
  const allowed = contexts ?? DEFAULT_COMMAND_CONTEXTS;
  return allowed.includes(place === 'guild' ? CommandContext.GUILD : CommandContext.BOT_DM);
}

/**
 * A row of `application_command_permissions` (docs/02): Integrations' "who can use it", by role,
 * by channel and (later, P3) by person. `commandId` is the command's id, or **the application's**
 * for "all its commands". Two special targets, as in Discord but internal: the `@everyone` role's
 * id is everyone, and the server's id with `channel` is every channel.
 */
export interface CommandPermissionEntry {
  readonly commandId: string;
  readonly targetId: string;
  readonly targetType: 'role' | 'user' | 'channel';
  readonly allowed: boolean;
}

/** Everything `canUseCommand` needs, already in memory (the API's caches): no queries. */
export interface CommandUse {
  /** A server's channel, or the DM with the bot (`contexts` 1). */
  readonly place: 'guild' | 'bot_dm';
  readonly applicationId: string;
  readonly commandId: string;
  readonly defaultMemberPermissions: bigint | null;
  /** The server's id (the "every channel" target) and its `@everyone` role's (everyone). */
  readonly guildId: string;
  readonly everyoneRoleId: string;
  /** The channel whose entries count: the channel itself or, in a thread, its parent's. */
  readonly channelId: string;
  readonly userId: string;
  /** The person's roles, without `@everyone`. */
  readonly roleIds: readonly string[];
  /** The person's permissions **in that channel** (resolved: the owner's are all of them). */
  readonly permissions: bigint;
  /** This server's entries of the application and of the command (others are ignored). */
  readonly entries: readonly CommandPermissionEntry[];
}

/**
 * Whether someone can use a command in a channel (docs/04, "Comandos de apps", the order).
 * Pure, so the list of a channel (`GET …/commands`) and using one (`POST /interactions`) decide
 * the same, from the same cached data. Discord's rules where its docs say them, and its client's
 * behaviour where they don't:
 *
 * 1. `USE_APPLICATION_COMMANDS` in the channel, always (P2). In a DM with the bot it's the only
 *    check: there are no roles, no entries, and `default_member_permissions` doesn't apply there.
 * 2. `ADMINISTRATOR` (and the owner, whose permissions are all of them) can use every command.
 * 3. **The channel**: the command's entry for this channel, else its "every channel" entry, else
 *    the application's for this channel, else the application's "every channel". The first one
 *    found decides: `false` stops it here; `true` (or none) goes on.
 * 4. **The person**, the command's entries first and then the application's (each level only if
 *    the one before has none that apply): their own entry; else their roles' (one allowed is
 *    enough, as roles add up); else `@everyone`'s. The first level that has one decides, and it
 *    overrides `default_member_permissions` either way (a `"0"` command can be given to a role).
 * 5. Else, `default_member_permissions` (`meetsDefaultMemberPermissions`).
 */
export function canUseCommand(use: CommandUse): boolean {
  if (!has(use.permissions, Permission.USE_APPLICATION_COMMANDS)) return false;
  if (use.place === 'bot_dm') return true;
  if (has(use.permissions, Permission.ADMINISTRATOR)) return true;

  const ofCommand = use.entries.filter((entry) => entry.commandId === use.commandId);
  const ofApplication =
    use.commandId === use.applicationId
      ? []
      : use.entries.filter((entry) => entry.commandId === use.applicationId);

  const channelEntry = (level: readonly CommandPermissionEntry[], id: string) =>
    level.find((entry) => entry.targetType === 'channel' && entry.targetId === id);
  const channel =
    channelEntry(ofCommand, use.channelId) ??
    channelEntry(ofCommand, use.guildId) ??
    channelEntry(ofApplication, use.channelId) ??
    channelEntry(ofApplication, use.guildId);
  if (channel !== undefined && !channel.allowed) return false;

  const roles = new Set(use.roleIds);
  for (const level of [ofCommand, ofApplication]) {
    const own = level.find((entry) => entry.targetType === 'user' && entry.targetId === use.userId);
    if (own !== undefined) return own.allowed;
    const ofRoles = level.filter(
      (entry) =>
        entry.targetType === 'role' &&
        entry.targetId !== use.everyoneRoleId &&
        roles.has(entry.targetId),
    );
    if (ofRoles.length > 0) return ofRoles.some((entry) => entry.allowed);
    const everyone = level.find(
      (entry) => entry.targetType === 'role' && entry.targetId === use.everyoneRoleId,
    );
    if (everyone !== undefined) return everyone.allowed;
  }
  return meetsDefaultMemberPermissions(use.defaultMemberPermissions, use.permissions);
}

// --- Who can use each command, in Integrations (U8; docs/04, "Comandos de apps") -------------

/**
 * Whether someone may change who uses a command in a server (Server settings › Integrations ›
 * a bot › Commands). `MANAGE_GUILD` (who sees Integrations and installs bots), and being able to
 * use the command **by its `default_member_permissions`** themselves: otherwise a moderator could
 * open `/ban` (`BAN_MEMBERS`) to their own role and ban through the bot. `permissions` are the
 * person's in the server (the owner's and an administrator's are all of them). For the
 * application's entry ("all its commands"), pass every command's requirement: it must meet all.
 */
export function canEditCommandPermissions(
  permissions: bigint,
  requirements: readonly (bigint | null)[],
): boolean {
  if (!has(permissions, Permission.MANAGE_GUILD)) return false;
  return requirements.every((required) => meetsDefaultMemberPermissions(required, permissions));
}

/** One "who can use it" entry as the web reads and writes it: a role or a channel (P3). */
export const commandPermissionSchema = z.object({
  /**
   * The role (the `@everyone` role's id is everyone) or the channel (the server's id is "every
   * channel"). Internal ids, as everywhere in `/api/v1`.
   */
  id: snowflakeSchema,
  type: z.enum(['role', 'channel']),
  allowed: z.boolean(),
});
export type CommandPermission = z.infer<typeof commandPermissionSchema>;

/**
 * The body of `PUT /api/v1/guilds/:guildId/applications/:applicationId/commands/:commandId/permissions`:
 * the whole list of that command's (or, with the application's id, all its commands') entries in
 * the server, like Discord's `PUT`. Empty: back to the defaults. Up to 100, each target once.
 */
export const putCommandPermissionsSchema = z.object({
  permissions: z
    .array(commandPermissionSchema)
    .max(COMMAND_LIMITS.permissionsPerCommand)
    .refine((list) => new Set(list.map((entry) => entry.id)).size === list.length, {
      message: 'Each role or channel goes once.',
    }),
});
export type PutCommandPermissions = z.infer<typeof putCommandPermissionsSchema>;

/** A command of the bot as Integrations shows it: in the person's language, with its default. */
export const guildCommandSchema = z.object({
  id: snowflakeSchema,
  /** `null`: global; else this server's. */
  guildId: snowflakeSchema.nullable(),
  type: commandTypeSchema,
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  /** In Klang's bits, as a string: `null` everyone, `"0"` only administrators. */
  defaultMemberPermissions: z.string().nullable(),
  /** Whether this person can change who uses it (`canEditCommandPermissions`). */
  editable: z.boolean(),
});
export type GuildCommand = z.infer<typeof guildCommandSchema>;

// --- What a person gets for a channel (`GET /api/v1/channels/:id/commands`) --------------------

export const channelCommandChoiceSchema = z.object({
  /** Already in the person's language. */
  name: z.string(),
  value: z.union([z.string(), z.number()]),
});
export type ChannelCommandChoice = z.infer<typeof channelCommandChoiceSchema>;

/** An option as the composer shows it: the canonical `name` (what's sent) and the localized ones. */
export interface ChannelCommandOption {
  type: number;
  /** What the value is sent with: the bot's name for it. */
  name: string;
  /** What's shown: in the person's language, or `name`. */
  displayName: string;
  /** In the person's language. */
  description: string;
  required?: boolean | undefined;
  choices?: ChannelCommandChoice[] | undefined;
  options?: ChannelCommandOption[] | undefined;
  channelTypes?: number[] | undefined;
  minValue?: number | undefined;
  maxValue?: number | undefined;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  autocomplete?: boolean | undefined;
}

export const channelCommandOptionSchema: z.ZodType<ChannelCommandOption> = z.object({
  type: commandOptionTypeSchema,
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  required: z.boolean().optional(),
  choices: z.array(channelCommandChoiceSchema).optional(),
  get options() {
    return z.array(channelCommandOptionSchema).optional();
  },
  channelTypes: z.array(z.int()).optional(),
  minValue: z.number().optional(),
  maxValue: z.number().optional(),
  minLength: z.int().optional(),
  maxLength: z.int().optional(),
  autocomplete: z.boolean().optional(),
});

export const channelCommandSchema = z.object({
  id: snowflakeSchema,
  applicationId: snowflakeSchema,
  /** `null`: a global command of the app; otherwise this server's own. */
  guildId: snowflakeSchema.nullable(),
  type: commandTypeSchema,
  /** The canonical name (`dado`), what the bot knows and what "Ana used /dado" shows. */
  name: z.string(),
  /** In the person's language (`dice`), or `name`. The picker searches both. */
  displayName: z.string(),
  /** In the person's language. Empty for user and message commands. */
  description: z.string(),
  options: z.array(channelCommandOptionSchema),
  nsfw: z.boolean(),
  /** Sent back when using it: a command changed since the list was read is refused (outdated). */
  version: snowflakeSchema,
});
export type ChannelCommand = z.infer<typeof channelCommandSchema>;

/** The application behind the commands: its icon and name head its group in the picker. */
export const commandApplicationSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  /** The bot's avatar (the application's icon), or `null`: the default one. */
  iconUrl: z.string().nullable(),
});
export type CommandApplication = z.infer<typeof commandApplicationSchema>;

/**
 * The answer of `GET /api/v1/channels/:id/commands`: what this person can use there, every kind
 * (the picker shows the CHAT_INPUT ones; right click › Apps, the USER and MESSAGE ones). Each
 * application once, not once per command.
 */
export const channelCommandsSchema = z.object({
  applications: z.array(commandApplicationSchema),
  commands: z.array(channelCommandSchema),
});
export type ChannelCommands = z.infer<typeof channelCommandsSchema>;

/**
 * `GET /api/v1/guilds/:guildId/applications/:applicationId/commands` (U8): an installed bot's
 * commands in a server (globals and the server's, the ones that can be used in a server) and who
 * can use them. `permissions` has one item per command with entries, and the application's under
 * its own id. Entries of a deleted role or channel aren't listed (they go with the next change).
 */
export const guildApplicationCommandsSchema = z.object({
  application: commandApplicationSchema,
  commands: z.array(guildCommandSchema),
  permissions: z.array(
    z.object({ commandId: snowflakeSchema, entries: z.array(commandPermissionSchema) }),
  ),
  /** Whether this person can change the application's entry ("all its commands"). */
  editableAll: z.boolean(),
});
export type GuildApplicationCommands = z.infer<typeof guildApplicationCommandsSchema>;

function toChannelOption(option: CommandOption, language: Language): ChannelCommandOption {
  const out: ChannelCommandOption = {
    type: option.type,
    name: option.name,
    displayName: localized(option.name, option.nameLocalizations, language),
    description: localized(option.description, option.descriptionLocalizations, language),
  };
  if (option.required !== undefined) out.required = option.required;
  if (option.choices !== undefined) {
    out.choices = option.choices.map((choice) => ({
      name: localized(choice.name, choice.nameLocalizations, language),
      value: choice.value,
    }));
  }
  if (option.options !== undefined) {
    out.options = option.options.map((child) => toChannelOption(child, language));
  }
  if (option.channelTypes !== undefined) out.channelTypes = [...option.channelTypes];
  if (option.minValue !== undefined) out.minValue = option.minValue;
  if (option.maxValue !== undefined) out.maxValue = option.maxValue;
  if (option.minLength !== undefined) out.minLength = option.minLength;
  if (option.maxLength !== undefined) out.maxLength = option.maxLength;
  if (option.autocomplete !== undefined) out.autocomplete = option.autocomplete;
  return out;
}

/** A stored command as a person of `language` sees it. Pure: the API's cache keeps the stored ones. */
export function toChannelCommand(command: StoredCommand, language: Language): ChannelCommand {
  return {
    id: command.id,
    applicationId: command.applicationId,
    guildId: command.guildId,
    type: command.type as CommandTypeValue,
    name: command.name,
    displayName: localized(command.name, command.nameLocalizations, language),
    description: localized(command.description, command.descriptionLocalizations, language),
    options: command.options.map((option) => toChannelOption(option, language)),
    nsfw: command.nsfw,
    version: command.version,
  };
}

// --- Using one (`POST /api/v1/interactions`) ----------------------------------------------------

/**
 * A value as the client sends it. The type isn't sent: it's the command's. A subcommand or a group
 * carries `options` and no `value`. USER, CHANNEL, ROLE and MENTIONABLE carry an internal id.
 */
export interface InteractionOptionInput {
  name: string;
  value?: string | number | boolean | undefined;
  options?: InteractionOptionInput[] | undefined;
  /** Autocomplete only: the option being typed (exactly one). */
  focused?: boolean | undefined;
}

export const interactionOptionInputSchema: z.ZodType<InteractionOptionInput> = z.object({
  name: z.string().min(1).max(COMMAND_LIMITS.nameLength),
  value: z.union([z.string().max(COMMAND_LIMITS.stringLength), z.number(), z.boolean()]).optional(),
  get options() {
    return z.array(interactionOptionInputSchema).max(COMMAND_LIMITS.options).optional();
  },
  focused: z.boolean().optional(),
});

const interactionBase = {
  commandId: snowflakeSchema,
  /** The `version` of the list it was chosen from: a changed command is refused, not guessed. */
  commandVersion: snowflakeSchema,
  channelId: snowflakeSchema,
  options: z.array(interactionOptionInputSchema).max(COMMAND_LIMITS.options).default([]),
  /**
   * The client makes it up, like a message's: the events of this interaction carry it, so the tab
   * that used the command finds its "thinking…" before the answer to this request arrives.
   */
  nonce: z.string().min(1).max(64).optional(),
};

/**
 * The body of `POST /api/v1/interactions`: using a command (`kind: 'command'`), or asking for
 * suggestions while an option with `autocomplete` is typed (`kind: 'autocomplete'`, one request
 * per pause). A user or message command carries `targetId` (the person or the message).
 */
export const createInteractionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('command'),
    ...interactionBase,
    targetId: snowflakeSchema.optional(),
  }),
  z.object({
    kind: z.literal('autocomplete'),
    ...interactionBase,
  }),
]);
export type CreateInteractionInput = z.input<typeof createInteractionSchema>;
export type CreateInteraction = z.infer<typeof createInteractionSchema>;

/** The client's `nonce` of an interaction, as in `interactionBase`. */
const interactionNonceSchema = z.string().min(1).max(64).optional();

/**
 * Pressing a button or choosing in a select of a bot's message (Klang 0.0.27; Discord's
 * `MESSAGE_COMPONENT`, interaction type 3). `values` only for a select: option values, or internal
 * ids of people, roles or channels. `ephemeral`: the message is an ephemeral one (it lives in
 * Valkey, `ephemeral-message:{id}`, not in `messages`): only a hint of where to look; the server
 * checks everything against the stored message (U3).
 */
export const componentInteractionSchema = z.object({
  kind: z.literal('component'),
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  ephemeral: z.boolean().optional(),
  customId: customIdSchema,
  /** The component's type (2 a button, 3 and 5-8 the selects): checked against the message. */
  componentType: z.literal([2, ...SELECT_COMPONENT_TYPES]),
  values: z
    .array(z.string().min(1).max(COMPONENT_LIMITS.optionValueLength))
    .max(COMPONENT_LIMITS.selectValues)
    .optional(),
  nonce: interactionNonceSchema,
});
export type ComponentInteraction = z.infer<typeof componentInteractionSchema>;

/**
 * Sending a modal (Klang 0.0.27; Discord's `MODAL_SUBMIT`, interaction type 5): `interactionId`
 * is the interaction the bot answered with the modal (callback 9), whose `interaction-modal:{id}`
 * it is checked against (U3). One field per text input or select, by its `customId`.
 */
export const modalSubmitInteractionSchema = z.object({
  kind: z.literal('modal_submit'),
  interactionId: snowflakeSchema,
  fields: z.array(modalSubmitFieldSchema).max(MODAL_LIMITS.components),
  nonce: interactionNonceSchema,
});
export type ModalSubmitInteraction = z.infer<typeof modalSubmitInteractionSchema>;

/**
 * Every body `POST /api/v1/interactions` takes from 0.0.27: a command, an autocomplete, a
 * component and a modal. U3 moves the route to it; until then the route reads
 * `createInteractionSchema` (the first two).
 */
export const interactionRequestSchema = z.discriminatedUnion('kind', [
  ...createInteractionSchema.options,
  componentInteractionSchema,
  modalSubmitInteractionSchema,
]);
export type InteractionRequest = z.infer<typeof interactionRequestSchema>;

/** The answer: the interaction's id. What follows arrives through the gateway (docs/03). */
export const interactionCreatedSchema = z.object({ id: snowflakeSchema });
export type InteractionCreated = z.infer<typeof interactionCreatedSchema>;

/** A suggestion of autocomplete, already in the person's language (`INTERACTION_AUTOCOMPLETE_RESULT`). */
export const autocompleteChoiceSchema = channelCommandChoiceSchema;
export type AutocompleteChoice = ChannelCommandChoice;

/**
 * What a message created by a command keeps of it (`messages.interaction_metadata`, jsonb, and
 * `Message.interactionMetadata`): "Ana used /dado". `type` is Discord's interaction type (2, a
 * command). `name` is the full name as typed: with its group and subcommand (`config set`).
 */
export const interactionMetadataSchema = z.object({
  id: snowflakeSchema,
  type: z.int(),
  /** Who used it. */
  userId: snowflakeSchema,
  name: z.string(),
  /** USER commands: the person. */
  targetUserId: snowflakeSchema.optional(),
  /** MESSAGE commands: the message. */
  targetMessageId: snowflakeSchema.optional(),
  /**
   * A component's (type 3, Klang 0.0.27; `name` is its `customId`): the message it was pressed
   * on. A modal's (type 5) carries the one of the component that opened it, if one did.
   */
  interactedMessageId: snowflakeSchema.optional(),
  /**
   * Who used it, as they are now (U6): the API adds it when it sends or reads the message (it
   * isn't stored in the jsonb), so "Ana used /dado" has a name without asking, and the bots'
   * `interaction_metadata.user`. Missing if that account was deleted, or from an older API.
   */
  user: publicUserSchema.optional(),
});
export type InteractionMetadata = z.infer<typeof interactionMetadataSchema>;
/** What `messages.interaction_metadata` keeps: the metadata without the user. */
export type StoredInteractionMetadata = Omit<InteractionMetadata, 'user'>;

// --- Checking the values against the command --------------------------------------------------

/** A value checked and typed: Discord's interaction option (`data.options`), with internal ids. */
export interface CommandValue {
  name: string;
  type: number;
  value?: string | number | boolean | undefined;
  options?: CommandValue[] | undefined;
  focused?: boolean | undefined;
}

/** What's wrong, and where (`path`: the option names from the top). */
export type CommandValueProblem =
  | { code: 'unknown_option'; path: string[] }
  | { code: 'duplicate_option'; path: string[] }
  | { code: 'missing_required'; path: string[] }
  | { code: 'subcommand_required'; path: string[] }
  | { code: 'wrong_type'; path: string[] }
  | { code: 'not_a_choice'; path: string[] }
  | { code: 'out_of_range'; path: string[] }
  | { code: 'too_short'; path: string[] }
  | { code: 'too_long'; path: string[] }
  | { code: 'unsupported_type'; path: string[] }
  | { code: 'target_required'; path: string[] }
  | { code: 'unexpected_target'; path: string[] }
  | { code: 'focused_required'; path: string[] }
  | { code: 'not_autocomplete'; path: string[] }
  /**
   * Only the API says it, after resolving (`POST /api/v1/interactions`): the person, role,
   * channel or message named isn't there, can't be seen, or isn't of the option's channel types.
   */
  | { code: 'unknown_reference'; path: string[] };

/**
 * The checked values: the options, typed (to deliver to the bot), the subcommand path (`['config',
 * 'set']`, for `interaction_metadata.name`), the ids to resolve (the API looks them up, checks a
 * channel's type with `channelTypeAllowed`, and fills Discord's `resolved`), and, for autocomplete,
 * the focused option.
 */
export interface CheckedCommandValues {
  options: CommandValue[];
  path: string[];
  references: { id: string; type: number; option: CommandOption; path: string[] }[];
  focused: { option: CommandOption; path: string[] } | null;
}

export type CommandValuesResult =
  { ok: true; values: CheckedCommandValues } | { ok: false; problem: CommandValueProblem };

/** What `validateCommandValues` needs of a command: a `StoredCommand` or a `ChannelCommand`. */
export interface ValidatableCommand {
  readonly type: number;
  readonly name: string;
  readonly options: readonly CommandOption[];
}

const SNOWFLAKE = /^\d{1,20}$/;
const REFERENCE_TYPES: ReadonlySet<number> = new Set([
  CommandOptionType.USER,
  CommandOptionType.CHANNEL,
  CommandOptionType.ROLE,
  CommandOptionType.MENTIONABLE,
]);

class Problem extends Error {
  constructor(readonly problem: CommandValueProblem) {
    super(problem.code);
  }
}

function fail(code: CommandValueProblem['code'], path: string[]): never {
  throw new Problem({ code, path });
}

function isGroupLike(option: CommandOption): boolean {
  return (
    option.type === CommandOptionType.SUB_COMMAND ||
    option.type === CommandOptionType.SUB_COMMAND_GROUP
  );
}

/**
 * Checks the values someone sends against a command (docs/12, 12.4): unknown and repeated options,
 * the required ones, each value's type, the choices, the ranges and the lengths, the subcommands
 * (exactly one, and inside a group exactly one), and the target of user and message commands.
 * Pure, and the same on the web and the API. The API always checks against the **stored**
 * command, never against what the client says it is.
 *
 * In `autocomplete` mode exactly one option is `focused`, it has `autocomplete`, its value is the
 * partial text (a string, or a number) and isn't checked against its limits; the required ones
 * may be missing.
 */
export function validateCommandValues(
  command: ValidatableCommand,
  input: {
    readonly options: readonly InteractionOptionInput[];
    readonly targetId?: string | undefined;
  },
  mode: 'command' | 'autocomplete' = 'command',
): CommandValuesResult {
  try {
    return { ok: true, values: check(command, input, mode) };
  } catch (error) {
    if (error instanceof Problem) return { ok: false, problem: error.problem };
    throw error;
  }
}

function check(
  command: ValidatableCommand,
  input: {
    readonly options: readonly InteractionOptionInput[];
    readonly targetId?: string | undefined;
  },
  mode: 'command' | 'autocomplete',
): CheckedCommandValues {
  const values: CheckedCommandValues = { options: [], path: [], references: [], focused: null };

  if (command.type !== CommandType.CHAT_INPUT) {
    // User and message commands: no options, a target, and nothing to autocomplete.
    if (mode === 'autocomplete') fail('not_autocomplete', []);
    if (input.options.length > 0) fail('unknown_option', [input.options[0]?.name ?? '']);
    if (input.targetId === undefined || !SNOWFLAKE.test(input.targetId)) {
      fail('target_required', []);
    }
    return values;
  }
  if (input.targetId !== undefined) fail('unexpected_target', []);

  values.options = checkLevel(command.options, input.options, [], values, mode);
  if (mode === 'autocomplete' && values.focused === null) fail('focused_required', []);
  return values;
}

/** One level of options: the command's, a group's or a subcommand's. */
function checkLevel(
  definitions: readonly CommandOption[],
  given: readonly InteractionOptionInput[],
  path: string[],
  values: CheckedCommandValues,
  mode: 'command' | 'autocomplete',
): CommandValue[] {
  const byName = new Map(definitions.map((option) => [option.name, option]));
  const seen = new Set<string>();
  for (const item of given) {
    if (seen.has(item.name)) fail('duplicate_option', [...path, item.name]);
    seen.add(item.name);
    if (!byName.has(item.name)) fail('unknown_option', [...path, item.name]);
  }

  // A level with subcommands (or groups) takes exactly one of them and nothing else.
  if (definitions.some(isGroupLike)) {
    const [chosen, ...rest] = given;
    if (chosen === undefined) fail('subcommand_required', path);
    if (rest.length > 0) fail('unknown_option', [...path, rest[0]?.name ?? '']);
    const definition = byName.get(chosen.name);
    if (definition === undefined || !isGroupLike(definition)) {
      fail('subcommand_required', [...path, chosen.name]);
    }
    if (chosen.value !== undefined || chosen.focused !== undefined) {
      fail('wrong_type', [...path, chosen.name]);
    }
    const childPath = [...path, chosen.name];
    values.path.push(chosen.name);
    const children = checkLevel(
      definition.options ?? [],
      chosen.options ?? [],
      childPath,
      values,
      mode,
    );
    // A group holds subcommands: an empty group is incomplete.
    if (definition.type === CommandOptionType.SUB_COMMAND_GROUP && children.length === 0) {
      fail('subcommand_required', childPath);
    }
    return [{ name: chosen.name, type: definition.type, options: children }];
  }

  const out: CommandValue[] = [];
  for (const item of given) {
    const definition = byName.get(item.name);
    if (definition === undefined) fail('unknown_option', [...path, item.name]);
    out.push(checkValue(definition, item, [...path, item.name], values, mode));
  }
  if (mode === 'command') {
    for (const definition of definitions) {
      if (definition.required === true && !seen.has(definition.name)) {
        fail('missing_required', [...path, definition.name]);
      }
    }
  }
  return out;
}

function checkValue(
  definition: CommandOption,
  item: InteractionOptionInput,
  path: string[],
  values: CheckedCommandValues,
  mode: 'command' | 'autocomplete',
): CommandValue {
  if (item.options !== undefined) fail('wrong_type', path);
  if (definition.type === CommandOptionType.ATTACHMENT) fail('unsupported_type', path);

  if (item.focused === true) {
    if (mode !== 'autocomplete') fail('wrong_type', path);
    if (values.focused !== null) fail('focused_required', path);
    if (definition.autocomplete !== true) fail('not_autocomplete', path);
    // The partial text: what's typed so far, unchecked against the limits.
    const partial = item.value ?? '';
    if (typeof partial === 'boolean') fail('wrong_type', path);
    values.focused = { option: definition, path };
    return { name: item.name, type: definition.type, value: partial, focused: true };
  }

  const value = item.value;
  if (value === undefined) fail('wrong_type', path);

  switch (definition.type) {
    case CommandOptionType.STRING: {
      if (typeof value !== 'string') fail('wrong_type', path);
      const length = Array.from(value).length;
      if (length < Math.max(1, definition.minLength ?? 0)) fail('too_short', path);
      if (length > Math.min(COMMAND_LIMITS.stringLength, definition.maxLength ?? Infinity)) {
        fail('too_long', path);
      }
      break;
    }
    case CommandOptionType.INTEGER:
    case CommandOptionType.NUMBER: {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('wrong_type', path);
      if (definition.type === CommandOptionType.INTEGER && !Number.isInteger(value)) {
        fail('wrong_type', path);
      }
      if (Math.abs(value) > COMMAND_NUMBER_LIMIT) fail('out_of_range', path);
      if (definition.minValue !== undefined && value < definition.minValue) {
        fail('out_of_range', path);
      }
      if (definition.maxValue !== undefined && value > definition.maxValue) {
        fail('out_of_range', path);
      }
      break;
    }
    case CommandOptionType.BOOLEAN:
      if (typeof value !== 'boolean') fail('wrong_type', path);
      break;
    case CommandOptionType.USER:
    case CommandOptionType.CHANNEL:
    case CommandOptionType.ROLE:
    case CommandOptionType.MENTIONABLE:
      if (typeof value !== 'string' || !SNOWFLAKE.test(value)) fail('wrong_type', path);
      break;
    default:
      fail('wrong_type', path);
  }

  if (definition.choices !== undefined && definition.choices.length > 0) {
    if (!definition.choices.some((choice) => choice.value === value)) fail('not_a_choice', path);
  }
  if (REFERENCE_TYPES.has(definition.type) && typeof value === 'string') {
    values.references.push({ id: value, type: definition.type, option: definition, path });
  }
  return { name: item.name, type: definition.type, value };
}

/**
 * Whether a channel of this Klang type fits a CHANNEL option: any, without `channelTypes`; with
 * them, only the listed ones (`COMMAND_CHANNEL_TYPE`). The API calls it on each resolved channel.
 */
export function channelTypeAllowed(
  option: Pick<CommandOption, 'channelTypes'>,
  type: 'text' | 'voice' | 'category' | 'thread',
): boolean {
  if (option.channelTypes === undefined || option.channelTypes.length === 0) return true;
  return option.channelTypes.includes(COMMAND_CHANNEL_TYPE[type]);
}

/** The full name typed, for `interaction_metadata.name`: `dado`, or `config set`. */
export function commandFullName(name: string, path: readonly string[]): string {
  return [name, ...path].join(' ');
}

// --- Delivery (docs/12, 12.4) -----------------------------------------------------------------

/** How long an interaction lives (in Valkey, `interaction:{id}`) and its token works: 15 minutes. */
export const INTERACTION_TTL_SECONDS = 15 * 60;

/** How long a bot has to answer before the person sees "The app didn't respond": 3 seconds. */
export const INTERACTION_RESPONSE_TIMEOUT_MS = 3000;

/**
 * Valkey's pubsub channel where the API publishes an application's interactions for the bot
 * gateway (`INTERACTION_CREATE`), when the application has no interactions URL. The message is
 * `{ "d": <the interaction in Discord's shape, compatible ids> }`, built once by the API (the HTTP
 * delivery sends the same object): the bot gateway only wraps it in its dispatch frame and sends
 * it to that application's sessions. Nothing is queued: a bot that isn't connected loses it, and
 * the person sees the timeout (as in Discord).
 */
export function interactionsChannel(applicationId: string | bigint): string {
  return `app:${applicationId.toString()}:interactions`;
}

/**
 * Application commands on the bots' side (Klang 0.0.26; docs/12, 6.1 and 13; docs/02,
 * `application_commands`): what a bot registers through `/api/v10` (create, edit and the bulk
 * `PUT`, global or per server), validated with Discord's rules, and the stored command back in
 * Discord's shape.
 *
 * - `apiCommandInputSchema` validates one command as Discord does (names, descriptions, the 11
 *   option types with their constraints, the nesting of subcommands and groups, 25 options and
 *   25 choices, the localizations, the 8000 characters) and turns it into what
 *   `application_commands` stores (`CommandInput`): the options in camelCase (`CommandOption`,
 *   @klang/shared) and `default_member_permissions` in **Klang's bits**. A problem is a `50035`
 *   with Discord's paths (`options.0.choices.3.value`) through `parseApiInput`.
 * - `toApiCommand` is the stored command as a bot reads it: compatible ids, the snake_case keys,
 *   the bits back to Discord's. The list `GET`s leave the translation maps out unless asked
 *   (`toListedApiCommand`, `with_localizations`), as Discord does.
 * - `sameCommand` tells an unchanged command (nothing is written), and `toApiCommandPermissions`
 *   gives a server's command permissions in Discord's shape (0.0.26, U2).
 *
 * The localizations keep every Discord locale a bot sends (32), so it reads back what it wrote;
 * a person sees only the ones that map to our 10 languages (`DISCORD_LOCALES_OF`). Unknown
 * locales are a `50035`, as in Discord.
 */
import {
  COMMAND_LIMITS,
  COMMAND_NAME_PATTERN,
  COMMAND_NUMBER_LIMIT,
  CommandOptionType,
  CommandType,
  discordLocaleSchema,
  isCommandNameLowercase,
  type CommandChoice,
  type CommandOption,
  type DiscordLocale,
  type Localizations,
  type StoredCommand,
} from '@klang/shared';
import type {
  APIApplicationCommand,
  APIApplicationCommandOption,
  APIApplicationCommandOptionChoice,
  APIGuildApplicationCommandPermissions,
  InteractionContextType,
} from 'discord-api-types/v10';
import { z } from 'zod';

import { compatId, roleIdToApi, type GuildIdContext } from './ids.js';
import {
  fromDiscordBits,
  parsePermissionBits,
  SYNTHESIZED_BITS,
  toDiscordBits,
  UNTRANSLATED_DISCORD_BITS,
} from './permissions.js';
import { ApiChannelType } from './types.js';

// --- What comes in -----------------------------------------------------------------------------

/** `name_localizations` and `description_localizations`: any Discord locale, or `null`. */
const localizationMapSchema = z
  .partialRecord(discordLocaleSchema, z.string())
  .nullable()
  .optional();

/** Discord's channel types a CHANNEL option can list (Klang has 0, 2, 4 and 11 of them). */
const KNOWN_CHANNEL_TYPES: ReadonlySet<number> = new Set(Object.values(ApiChannelType));

const boundSchema = z.number().min(-COMMAND_NUMBER_LIMIT).max(COMMAND_NUMBER_LIMIT);

/** A choice as a bot sends it. Its value's type is checked against its option's below. */
const apiChoiceSchema = z.object({
  name: z.string(),
  name_localizations: localizationMapSchema,
  value: z.union([z.string(), z.number()]),
});

/** An option as a bot sends it. `null` counts as missing (some libraries send it). */
export interface ApiCommandOptionInput {
  type: number;
  name: string;
  name_localizations?: Partial<Record<string, string>> | null | undefined;
  description: string;
  description_localizations?: Partial<Record<string, string>> | null | undefined;
  required?: boolean | null | undefined;
  choices?: z.infer<typeof apiChoiceSchema>[] | null | undefined;
  options?: ApiCommandOptionInput[] | null | undefined;
  channel_types?: number[] | null | undefined;
  min_value?: number | null | undefined;
  max_value?: number | null | undefined;
  min_length?: number | null | undefined;
  max_length?: number | null | undefined;
  autocomplete?: boolean | null | undefined;
}

const apiOptionSchema: z.ZodType<ApiCommandOptionInput> = z.object({
  type: z.int().min(CommandOptionType.SUB_COMMAND).max(CommandOptionType.ATTACHMENT),
  name: z.string(),
  name_localizations: localizationMapSchema,
  description: z.string(),
  description_localizations: localizationMapSchema,
  required: z.boolean().nullish(),
  choices: z.array(apiChoiceSchema).max(COMMAND_LIMITS.choices).nullish(),
  get options() {
    return z.array(apiOptionSchema).max(COMMAND_LIMITS.options).nullish();
  },
  channel_types: z.array(z.int()).max(20).nullish(),
  min_value: boundSchema.nullish(),
  max_value: boundSchema.nullish(),
  min_length: z.int().min(0).max(COMMAND_LIMITS.stringLength).nullish(),
  max_length: z.int().min(1).max(COMMAND_LIMITS.stringLength).nullish(),
  autocomplete: z.boolean().nullish(),
});

/** A bitfield of Discord's (a string of digits, or a number), `null`, or missing. */
const apiBitsSchema = z
  .union([z.string(), z.number()])
  .nullish()
  .transform((raw, context) => {
    if (raw === null || raw === undefined) return raw;
    const bits = parsePermissionBits(raw);
    if (bits === null) {
      context.addIssue({ code: 'custom', message: 'Not a valid permission bitfield.' });
      return z.NEVER;
    }
    return bits;
  });

const apiCommandFields = {
  /** The bulk `PUT` may carry the id of the command it updates (compatible or internal). */
  id: z.union([z.string().regex(/^\d{1,20}$/), z.number()]).optional(),
  type: z
    .union([
      z.literal(CommandType.CHAT_INPUT),
      z.literal(CommandType.USER),
      z.literal(CommandType.MESSAGE),
    ])
    .optional(),
  name: z.string(),
  name_localizations: localizationMapSchema,
  description: z.string().optional(),
  description_localizations: localizationMapSchema,
  options: z.array(apiOptionSchema).max(COMMAND_LIMITS.options).nullish(),
  default_member_permissions: apiBitsSchema,
  /** Deprecated by Discord, still honoured: `false` is "not in DMs" (`contexts: [0]`). */
  dm_permission: z.boolean().nullish(),
  /** Deprecated by Discord, ignored (`default_member_permissions` replaced it). */
  default_permission: z.boolean().nullish(),
  /** Klang only installs in servers (`0`); a user install (`1`) is phase F. Read and ignored. */
  integration_types: z.array(z.int().min(0).max(1)).max(2).nullish(),
  contexts: z.array(z.int().min(0).max(2)).max(3).nullish(),
  nsfw: z.boolean().nullish(),
};

/**
 * What `application_commands` stores of a command (without the ids, the scope and the version,
 * which the route sets).
 */
export interface CommandInput {
  type: 1 | 2 | 3;
  name: string;
  nameLocalizations: Localizations | null;
  description: string;
  descriptionLocalizations: Localizations | null;
  options: CommandOption[];
  /** In Klang's bits (docs/04): `null` everyone, `0` only administrators. */
  defaultMemberPermissions: bigint | null;
  contexts: number[] | null;
  nsfw: boolean;
  /** The id the bulk `PUT` named, as it came (the route resolves it). */
  id?: string | undefined;
}

type Path = (string | number)[];
type Issue = (path: Path, message: string) => void;

const NAME_MESSAGE =
  'Must be 1-32 lowercase letters, numbers, “-” or “_”, without spaces (Discord’s rule).';

function checkName(name: string, chatInput: boolean, path: Path, issue: Issue): void {
  if (chatInput) {
    if (!COMMAND_NAME_PATTERN.test(name) || !isCommandNameLowercase(name))
      issue(path, NAME_MESSAGE);
  } else if (name.trim().length === 0 || Array.from(name).length > COMMAND_LIMITS.nameLength) {
    issue(path, 'Must be between 1 and 32 characters long.');
  }
}

function checkDescription(text: string, path: Path, issue: Issue): void {
  const length = Array.from(text).length;
  if (length < 1 || length > COMMAND_LIMITS.descriptionLength) {
    issue(path, 'Must be between 1 and 100 characters long.');
  }
}

function checkLocalizations(
  map: Partial<Record<string, string>> | null | undefined,
  each: (text: string, path: Path) => void,
  path: Path,
): void {
  if (map == null) return;
  for (const [locale, text] of Object.entries(map)) {
    if (text !== undefined) each(text, [...path, locale]);
  }
}

/** The longest of a text and its translations: what Discord adds up for the 8000. */
function longest(base: string, map: Partial<Record<string, string>> | null | undefined): number {
  let most = Array.from(base).length;
  for (const text of Object.values(map ?? {})) {
    if (text !== undefined) most = Math.max(most, Array.from(text).length);
  }
  return most;
}

const VALUE_TYPES: ReadonlySet<number> = new Set([
  CommandOptionType.STRING,
  CommandOptionType.INTEGER,
  CommandOptionType.NUMBER,
]);

/** One level of options (the command's, a group's or a subcommand's), with Discord's rules. */
function checkOptions(
  options: readonly ApiCommandOptionInput[],
  level: 'top' | 'group' | 'subcommand',
  path: Path,
  issue: Issue,
): number {
  let total = 0;
  const names = new Set<string>();
  let optionalSeen = false;
  const subcommands = options.filter(
    (option) =>
      option.type === CommandOptionType.SUB_COMMAND ||
      option.type === CommandOptionType.SUB_COMMAND_GROUP,
  ).length;
  if (subcommands > 0 && subcommands < options.length) {
    issue(path, 'Subcommands and groups can’t be mixed with other options.');
  }

  options.forEach((option, index) => {
    const at: Path = [...path, index];
    checkName(option.name, true, [...at, 'name'], issue);
    checkLocalizations(
      option.name_localizations,
      (text, where) => {
        checkName(text, true, where, issue);
      },
      [...at, 'name_localizations'],
    );
    checkDescription(option.description, [...at, 'description'], issue);
    checkLocalizations(
      option.description_localizations,
      (text, where) => {
        checkDescription(text, where, issue);
      },
      [...at, 'description_localizations'],
    );
    if (names.has(option.name)) issue([...at, 'name'], 'Option names must be unique.');
    names.add(option.name);
    total +=
      longest(option.name, option.name_localizations) +
      longest(option.description, option.description_localizations);

    const isGroup = option.type === CommandOptionType.SUB_COMMAND_GROUP;
    const isSub = option.type === CommandOptionType.SUB_COMMAND;
    if (isGroup && level !== 'top') issue([...at, 'type'], 'A group only goes at the top level.');
    if (isSub && level === 'subcommand') {
      issue([...at, 'type'], 'A subcommand can’t go inside a subcommand.');
    }
    if (level === 'group' && !isSub) issue([...at, 'type'], 'A group only holds subcommands.');

    if (isGroup || isSub) {
      if (option.required === true) issue([...at, 'required'], 'A subcommand can’t be required.');
      const children = option.options ?? [];
      if (isGroup && children.length === 0) {
        issue([...at, 'options'], 'A group needs at least one subcommand.');
      }
      total += checkOptions(children, isGroup ? 'group' : 'subcommand', [...at, 'options'], issue);
      for (const field of [
        'choices',
        'channel_types',
        'min_value',
        'max_value',
        'min_length',
        'max_length',
      ] as const) {
        if (option[field] != null) issue([...at, field], 'Not allowed on a subcommand.');
      }
      if (option.autocomplete === true) issue([...at, 'autocomplete'], 'Not allowed here.');
      return;
    }

    // A value option.
    if (option.options != null && option.options.length > 0) {
      issue([...at, 'options'], 'Only subcommands and groups have options.');
    }
    if (option.required === true) {
      if (optionalSeen) issue([...at, 'required'], 'Required options must go first.');
    } else {
      optionalSeen = true;
    }
    total += checkValueOption(option, at, issue);
  });
  return total;
}

function checkValueOption(option: ApiCommandOptionInput, at: Path, issue: Issue): number {
  let total = 0;
  const type = option.type;
  const choices = option.choices ?? [];

  if (choices.length > 0) {
    if (!VALUE_TYPES.has(type))
      issue([...at, 'choices'], 'Only text and number options have choices.');
    if (option.autocomplete === true) {
      issue([...at, 'autocomplete'], 'Autocomplete can’t be used with choices.');
    }
    choices.forEach((choice, index) => {
      const where: Path = [...at, 'choices', index];
      const nameLength = Array.from(choice.name).length;
      if (nameLength < 1 || nameLength > COMMAND_LIMITS.choiceNameLength) {
        issue([...where, 'name'], 'Must be between 1 and 100 characters long.');
      }
      checkLocalizations(
        choice.name_localizations,
        (text, path) => {
          const length = Array.from(text).length;
          if (length < 1 || length > COMMAND_LIMITS.choiceNameLength) {
            issue(path, 'Must be between 1 and 100 characters long.');
          }
        },
        [...where, 'name_localizations'],
      );
      total += longest(choice.name, choice.name_localizations);
      const value = choice.value;
      if (type === CommandOptionType.STRING) {
        if (typeof value !== 'string') issue([...where, 'value'], 'Must be a string.');
        else {
          const length = Array.from(value).length;
          if (length < 1 || length > COMMAND_LIMITS.choiceValueLength) {
            issue([...where, 'value'], 'Must be between 1 and 100 characters long.');
          }
          total += length;
        }
      } else if (type === CommandOptionType.INTEGER || type === CommandOptionType.NUMBER) {
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          Math.abs(value) > COMMAND_NUMBER_LIMIT ||
          (type === CommandOptionType.INTEGER && !Number.isInteger(value))
        ) {
          issue([...where, 'value'], 'Must be a number of the option’s type.');
        } else {
          total += String(value).length;
        }
      }
    });
  }

  const numeric = type === CommandOptionType.INTEGER || type === CommandOptionType.NUMBER;
  for (const field of ['min_value', 'max_value'] as const) {
    const bound = option[field];
    if (bound == null) continue;
    if (!numeric) issue([...at, field], 'Only number options have a range.');
    else if (type === CommandOptionType.INTEGER && !Number.isInteger(bound)) {
      issue([...at, field], 'Must be an integer.');
    }
  }
  if (option.min_value != null && option.max_value != null && option.min_value > option.max_value) {
    issue([...at, 'min_value'], 'Can’t be more than max_value.');
  }
  for (const field of ['min_length', 'max_length'] as const) {
    if (option[field] != null && type !== CommandOptionType.STRING) {
      issue([...at, field], 'Only text options have a length.');
    }
  }
  if (
    option.min_length != null &&
    option.max_length != null &&
    option.min_length > option.max_length
  ) {
    issue([...at, 'min_length'], 'Can’t be more than max_length.');
  }
  if (option.channel_types != null && option.channel_types.length > 0) {
    if (type !== CommandOptionType.CHANNEL) {
      issue([...at, 'channel_types'], 'Only channel options have channel types.');
    }
    option.channel_types.forEach((channelType, index) => {
      if (!KNOWN_CHANNEL_TYPES.has(channelType)) {
        issue([...at, 'channel_types', index], 'Not a channel type.');
      }
    });
  }
  if (option.autocomplete === true && !VALUE_TYPES.has(type)) {
    issue([...at, 'autocomplete'], 'Only text and number options autocomplete.');
  }
  return total;
}

/**
 * Discord's `default_member_permissions` → Klang's (docs/04): what the command **requires**.
 * Translated bits go to theirs; a synthesized one requires the Klang permission it comes from
 * (`EMBED_LINKS` requires writing; `USE_EXTERNAL_EMOJIS`, nothing); and one Klang has no pair for
 * (`USE_SOUNDBOARD`…) can't be met by anyone but an administrator, so the command becomes
 * "only administrators" (`0`). `null` stays `null` (everyone).
 */
export function defaultMemberPermissionsFromApi(discord: bigint | null): bigint | null {
  if (discord === null) return null;
  if (discord === 0n) return 0n;
  let klang = fromDiscordBits(discord).klang;
  let untranslated = discord & UNTRANSLATED_DISCORD_BITS;
  for (const entry of SYNTHESIZED_BITS) {
    if ((untranslated & entry.bit) === 0n) continue;
    untranslated &= ~entry.bit;
    // "Any of them" can't be a requirement: the first one (BYPASS_SLOWMODE: MANAGE_MESSAGES).
    const lowest = entry.from & -entry.from;
    klang |= lowest;
  }
  if (untranslated !== 0n) return 0n;
  return klang === 0n ? null : klang;
}

/** Klang's requirement → what a bot reads: the translated bits only (it reads back what it wrote). */
export function defaultMemberPermissionsToApi(klang: bigint | null): string | null {
  return klang === null ? null : toDiscordBits(klang, 0n).toString();
}

function cleanLocalizations(
  map: Partial<Record<string, string>> | null | undefined,
): Localizations | null {
  if (map == null) return null;
  const out: Localizations = {};
  for (const [locale, text] of Object.entries(map)) {
    if (text !== undefined) out[locale as keyof Localizations] = text;
  }
  return Object.keys(out).length === 0 ? null : out;
}

function toStoredOption(option: ApiCommandOptionInput): CommandOption {
  const nameLocalizations = cleanLocalizations(option.name_localizations);
  const descriptionLocalizations = cleanLocalizations(option.description_localizations);
  const choices = (option.choices ?? []).map((choice): CommandChoice => {
    const localizations = cleanLocalizations(choice.name_localizations);
    return localizations === null
      ? { name: choice.name, value: choice.value }
      : { name: choice.name, nameLocalizations: localizations, value: choice.value };
  });
  return {
    type: option.type,
    name: option.name,
    ...(nameLocalizations === null ? {} : { nameLocalizations }),
    description: option.description,
    ...(descriptionLocalizations === null ? {} : { descriptionLocalizations }),
    ...(option.required === true ? { required: true } : {}),
    ...(choices.length > 0 ? { choices } : {}),
    ...(option.options != null && option.options.length > 0
      ? { options: option.options.map(toStoredOption) }
      : {}),
    ...(option.channel_types != null && option.channel_types.length > 0
      ? { channelTypes: [...option.channel_types] }
      : {}),
    ...(option.min_value == null ? {} : { minValue: option.min_value }),
    ...(option.max_value == null ? {} : { maxValue: option.max_value }),
    ...(option.min_length == null ? {} : { minLength: option.min_length }),
    ...(option.max_length == null ? {} : { maxLength: option.max_length }),
    ...(option.autocomplete === true ? { autocomplete: true } : {}),
  };
}

/**
 * One command as a bot sends it (`POST`, each item of the bulk `PUT`; a `PATCH` is merged over the
 * stored command first, `toApiCommand`, and then goes through this too), validated and turned into
 * `CommandInput`.
 */
export const apiCommandInputSchema = z
  .object(apiCommandFields)
  .superRefine((command, context) => {
    const issue: Issue = (path, message) => {
      context.addIssue({ code: 'custom', path, message });
    };
    const type = command.type ?? CommandType.CHAT_INPUT;
    const chatInput = type === CommandType.CHAT_INPUT;
    checkName(command.name, chatInput, ['name'], issue);
    checkLocalizations(
      command.name_localizations,
      (text, path) => {
        checkName(text, chatInput, path, issue);
      },
      ['name_localizations'],
    );
    let total = longest(command.name, command.name_localizations);

    if (chatInput) {
      checkDescription(command.description ?? '', ['description'], issue);
      checkLocalizations(
        command.description_localizations,
        (text, path) => {
          checkDescription(text, path, issue);
        },
        ['description_localizations'],
      );
      total += longest(command.description ?? '', command.description_localizations);
      total += checkOptions(command.options ?? [], 'top', ['options'], issue);
    } else {
      // User and message commands: no description and no options, as in Discord.
      if ((command.description ?? '') !== '')
        issue(['description'], 'Must be empty for this type.');
      if (command.options != null && command.options.length > 0) {
        issue(['options'], 'Only slash commands have options.');
      }
    }
    if (total > COMMAND_LIMITS.totalLength) {
      issue([], 'A command’s names, descriptions and choices can’t pass 8000 characters.');
    }
  })
  .transform((command): CommandInput => {
    const type = command.type ?? CommandType.CHAT_INPUT;
    let contexts = command.contexts == null ? null : [...new Set(command.contexts)];
    if (contexts === null && command.dm_permission === false) contexts = [0];
    return {
      type,
      name: command.name,
      nameLocalizations: cleanLocalizations(command.name_localizations),
      description: type === CommandType.CHAT_INPUT ? (command.description ?? '') : '',
      descriptionLocalizations:
        type === CommandType.CHAT_INPUT
          ? cleanLocalizations(command.description_localizations)
          : null,
      options: type === CommandType.CHAT_INPUT ? (command.options ?? []).map(toStoredOption) : [],
      defaultMemberPermissions: defaultMemberPermissionsFromApi(
        command.default_member_permissions ?? null,
      ),
      contexts,
      nsfw: command.nsfw === true,
      ...(command.id === undefined ? {} : { id: String(command.id) }),
    };
  });

/** The bulk `PUT`: the whole list of a scope (up to 100 + 15 + 15; the route counts by type). */
export const apiCommandListSchema = z
  .array(apiCommandInputSchema)
  .max(
    COMMAND_LIMITS.chatInputPerScope + COMMAND_LIMITS.userPerScope + COMMAND_LIMITS.messagePerScope,
  )
  .superRefine((commands, context) => {
    const seen = new Set<string>();
    commands.forEach((command, index) => {
      const key = `${String(command.type)}:${command.name}`;
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'name'],
          message: 'Two commands of the same type can’t have the same name.',
        });
      }
      seen.add(key);
    });
    const count = (type: number) => commands.filter((command) => command.type === type).length;
    if (count(CommandType.CHAT_INPUT) > COMMAND_LIMITS.chatInputPerScope) {
      context.addIssue({ code: 'custom', path: [], message: 'Up to 100 slash commands.' });
    }
    if (count(CommandType.USER) > COMMAND_LIMITS.userPerScope) {
      context.addIssue({ code: 'custom', path: [], message: 'Up to 15 user commands.' });
    }
    if (count(CommandType.MESSAGE) > COMMAND_LIMITS.messagePerScope) {
      context.addIssue({ code: 'custom', path: [], message: 'Up to 15 message commands.' });
    }
  });

// --- What goes out -----------------------------------------------------------------------------

function apiLocalizations(map: Localizations | null | undefined): Record<string, string> | null {
  return map == null ? null : { ...map };
}

function toApiChoice(choice: CommandChoice): APIApplicationCommandOptionChoice {
  return {
    name: choice.name,
    name_localizations: apiLocalizations(choice.nameLocalizations),
    value: choice.value,
  };
}

/** A stored option in Discord's shape (only the fields of its type, as Discord returns them). */
export function toApiCommandOption(option: CommandOption): APIApplicationCommandOption {
  const out: Record<string, unknown> = {
    type: option.type,
    name: option.name,
    name_localizations: apiLocalizations(option.nameLocalizations),
    description: option.description,
    description_localizations: apiLocalizations(option.descriptionLocalizations),
  };
  if (option.required === true) out['required'] = true;
  if (option.choices !== undefined) out['choices'] = option.choices.map(toApiChoice);
  if (option.options !== undefined) out['options'] = option.options.map(toApiCommandOption);
  if (option.channelTypes !== undefined) out['channel_types'] = [...option.channelTypes];
  if (option.minValue !== undefined) out['min_value'] = option.minValue;
  if (option.maxValue !== undefined) out['max_value'] = option.maxValue;
  if (option.minLength !== undefined) out['min_length'] = option.minLength;
  if (option.maxLength !== undefined) out['max_length'] = option.maxLength;
  if (option.autocomplete === true) out['autocomplete'] = true;
  // The shape is built field by field from a validated option; discord-api-types' union of the
  // 11 option interfaces can't follow a record.
  return out as unknown as APIApplicationCommandOption;
}

/**
 * A stored command as a bot reads it (`GET`, and the answer of `POST`, `PATCH` and `PUT`):
 * compatible ids, Discord's keys and bits. `integration_types` is always `[0]` (server installs).
 */
export function toApiCommand(command: StoredCommand): APIApplicationCommand {
  return {
    id: compatId(command.id),

    type: command.type,
    application_id: compatId(command.applicationId),
    ...(command.guildId === null ? {} : { guild_id: compatId(command.guildId) }),
    name: command.name,
    name_localizations: apiLocalizations(command.nameLocalizations),
    description: command.description,
    description_localizations: apiLocalizations(command.descriptionLocalizations),
    ...(command.type === CommandType.CHAT_INPUT
      ? { options: command.options.map(toApiCommandOption) }
      : {}),
    default_member_permissions: defaultMemberPermissionsToApi(command.defaultMemberPermissions),
    dm_permission: command.contexts === null || command.contexts.includes(1),
    nsfw: command.nsfw,
    integration_types: [0],
    contexts: command.contexts === null ? null : (command.contexts as InteractionContextType[]),
    version: compatId(command.version),
  };
}

// --- Listing (`GET …/commands`) ----------------------------------------------------------------

/** `true`, `false`, `1` or `0`, as a query string carries a boolean (any case). */
const queryBooleanSchema = z
  .string()
  .regex(/^(?:true|false|1|0)$/i, { message: 'Must be a boolean.' })
  .optional()
  .transform((value) => value !== undefined && (value.toLowerCase() === 'true' || value === '1'));

/**
 * The list `GET`s (`/applications/{app}/commands` and the server's): `with_localizations` brings
 * the whole translation maps; without it, as in Discord, only the one of the asker's locale.
 */
export const listCommandsQuerySchema = z.object({ with_localizations: queryBooleanSchema });

/** A Discord locale from the `X-Discord-Locale` header, or `null` if it isn't one. */
export function discordLocaleFromHeader(raw: unknown): DiscordLocale | null {
  if (typeof raw !== 'string') return null;
  const parsed = discordLocaleSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : null;
}

type Listed = Record<string, unknown>;

/** One object of the list without its maps: the locale's text as `*_localized`, if one was asked. */
function listedWithoutMaps(item: Listed, locale: DiscordLocale | null, fields: readonly string[]) {
  const maps = new Set(fields.map((field) => `${field}_localizations`));
  const out: Listed = Object.fromEntries(Object.entries(item).filter(([key]) => !maps.has(key)));
  if (locale === null) return out;
  for (const field of fields) {
    const map = item[`${field}_localizations`] as
      Partial<Record<string, string>> | null | undefined;
    const text = item[field];
    if (typeof text === 'string') out[`${field}_localized`] = map?.[locale] ?? text;
  }
  return out;
}

function listedOption(option: Listed, locale: DiscordLocale | null): Listed {
  const out = listedWithoutMaps(option, locale, ['name', 'description']);
  if (Array.isArray(out['choices'])) {
    out['choices'] = (out['choices'] as Listed[]).map((choice) =>
      listedWithoutMaps(choice, locale, ['name']),
    );
  }
  if (Array.isArray(out['options'])) {
    out['options'] = (out['options'] as Listed[]).map((child) => listedOption(child, locale));
  }
  return out;
}

/**
 * A command as the list `GET`s give it (Discord's rule): with `with_localizations`, the same as
 * `toApiCommand`; without it, no `name_localizations` nor `description_localizations` (in the
 * command, its options and their choices), and, when the request said its locale
 * (`X-Discord-Locale`), `name_localized` and `description_localized` in it (the base text if
 * there's no translation).
 */
export function toListedApiCommand(
  command: StoredCommand,
  options: { readonly withLocalizations: boolean; readonly locale: DiscordLocale | null },
): APIApplicationCommand {
  const full = toApiCommand(command);
  if (options.withLocalizations) return full;
  const out = listedWithoutMaps(full as unknown as Listed, options.locale, ['name', 'description']);
  if (Array.isArray(out['options'])) {
    out['options'] = (out['options'] as Listed[]).map((option) =>
      listedOption(option, options.locale),
    );
  }
  // Built from `toApiCommand`'s own output, key by key; only the maps change.
  return out as unknown as APIApplicationCommand;
}

// --- Comparing (an unchanged command isn't written again) -------------------------------------

/** JSON with the keys of every object sorted, and `undefined` keys dropped: Postgres's jsonb
 * doesn't keep the order a bot wrote. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === 'bigint') return inner.toString();
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(inner).sort()) {
      sorted[key] = (inner as Record<string, unknown>)[key];
    }
    return sorted;
  });
}

function sameContexts(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return canonical([...new Set(a)].sort()) === canonical([...new Set(b)].sort());
}

/**
 * Whether what a bot sent says nothing new about a stored command (the same type, name,
 * descriptions, translations, options, permissions, contexts and `nsfw`). The libraries send their
 * whole list on every start: an unchanged command keeps its version, nothing is written and nobody
 * is told.
 */
export function sameCommand(stored: StoredCommand, input: CommandInput): boolean {
  return (
    stored.type === input.type &&
    stored.name === input.name &&
    stored.description === input.description &&
    stored.nsfw === input.nsfw &&
    stored.defaultMemberPermissions === input.defaultMemberPermissions &&
    sameContexts(stored.contexts, input.contexts) &&
    canonical(stored.nameLocalizations ?? null) === canonical(input.nameLocalizations) &&
    canonical(stored.descriptionLocalizations ?? null) ===
      canonical(input.descriptionLocalizations) &&
    canonical(stored.options) === canonical(input.options)
  );
}

// --- Permissions (`GET …/commands/permissions`) ------------------------------------------------

/** A row of `application_command_permissions`, with internal ids. */
export interface CommandPermissionSource {
  /** The command, or the application's id for "all its commands". */
  readonly commandId: string;
  readonly targetId: string;
  readonly targetType: 'role' | 'user' | 'channel';
  readonly allowed: boolean;
}

const PERMISSION_TYPE = { role: 1, user: 2, channel: 3 } as const;

/**
 * The permissions of an application's commands in a server, in Discord's shape: one object per
 * command (or per application, `id` = the application's), in the order of the rows. The two
 * constants are Discord's: `@everyone` is the server's id, and "every channel" is the server's id
 * minus one (both compatible).
 */
export function toApiCommandPermissions(
  context: GuildIdContext,
  applicationId: string,
  rows: readonly CommandPermissionSource[],
): APIGuildApplicationCommandPermissions[] {
  const byCommand = new Map<string, APIGuildApplicationCommandPermissions>();
  for (const row of rows) {
    let entry = byCommand.get(row.commandId);
    if (entry === undefined) {
      entry = {
        id: compatId(row.commandId),
        application_id: compatId(applicationId),
        guild_id: compatId(context.guildId),
        permissions: [],
      };
      byCommand.set(row.commandId, entry);
    }
    let id: string;
    if (row.targetType === 'role') id = roleIdToApi(context, row.targetId);
    else if (row.targetType === 'channel' && row.targetId === context.guildId) {
      id = (BigInt(compatId(context.guildId)) - 1n).toString();
    } else id = compatId(row.targetId);
    entry.permissions.push({
      id,
      type: PERMISSION_TYPE[row.targetType],
      permission: row.allowed,
    });
  }
  return [...byCommand.values()];
}

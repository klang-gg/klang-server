/**
 * The bots' slash commands in the composer (Klang 0.0.26; docs/08, "El selector de comandos";
 * docs/12, B.8): what the picker lists and how it ranks it, and the command editor that follows
 * (the chip and one field per option), as a reducer. The pure part, without React, the network or
 * the DOM; the components are in components/command-composer.tsx and the state that comes through
 * the gateway (the interaction's "thinking…", the ephemeral messages) in lib/interactions.ts.
 *
 * The values are checked with `validateCommandValues` (@klang/shared), the same check the API
 * runs against the stored command, so what's refused here would be refused there too.
 */
import {
  COMMAND_CHANNEL_TYPE,
  CommandOptionType,
  CommandType,
  validateCommandValues,
  type ChannelCommand,
  type ChannelCommandOption,
  type ChannelCommands,
  type CommandApplication,
  type CommandValueProblem,
  type InteractionOptionInput,
} from '@klang/shared';

// --- The picker ------------------------------------------------------------------------------

/**
 * One row of the picker: a command, or one of its subcommands (`/config set`), which is what
 * can be used: a command with subcommands isn't used alone (Discord lists them the same way).
 */
export interface CommandEntry {
  /** Unique in the list: the command's id and the subcommand's path. */
  readonly key: string;
  readonly command: ChannelCommand;
  /** Its app (the icon and the name), or null if the list didn't bring it. */
  readonly application: CommandApplication | null;
  /** The subcommand's path, with the names the bot knows: `['config', 'set']`, or `[]`. */
  readonly path: readonly string[];
  /** What's typed after the `/`, in the person's language: `dado`, `config set`. */
  readonly displayName: string;
  /** The same with the names the bot knows (also matched: a guide may say it in English). */
  readonly name: string;
  /** The leaf's description, in the person's language. */
  readonly description: string;
  /** The leaf's options that can be filled in Klang (without files: see `needsFile`). */
  readonly options: readonly ChannelCommandOption[];
  /**
   * It asks for a file, which can't be sent with a command until the attachments come to them
   * (Klang 0.0.27): it shows, but can't be chosen, and says why. An **optional** file option
   * is only left out: the command works without it.
   */
  readonly needsFile: boolean;
}

function isGroupLike(option: ChannelCommandOption): boolean {
  return (
    option.type === CommandOptionType.SUB_COMMAND ||
    option.type === CommandOptionType.SUB_COMMAND_GROUP
  );
}

function entryOf(
  command: ChannelCommand,
  application: CommandApplication | null,
  leaf: readonly ChannelCommandOption[],
  path: readonly ChannelCommandOption[],
  description: string,
): CommandEntry {
  const canonical = path.map((option) => option.name);
  return {
    key: [command.id, ...canonical].join(':'),
    command,
    application,
    path: canonical,
    displayName: [command.displayName, ...path.map((option) => option.displayName)].join(' '),
    name: [command.name, ...canonical].join(' '),
    description,
    options: leaf.filter((option) => option.type !== CommandOptionType.ATTACHMENT),
    needsFile: leaf.some(
      (option) => option.type === CommandOptionType.ATTACHMENT && option.required === true,
    ),
  };
}

/**
 * Every row of the picker from the list of a channel (`GET /api/v1/channels/:id/commands`):
 * only the slash commands (the others are right click › Apps), each subcommand on its own row,
 * by app and then by name, so the rows of an app go together.
 */
export function commandEntries(data: ChannelCommands): CommandEntry[] {
  const applications = new Map(data.applications.map((app) => [app.id, app]));
  const entries: CommandEntry[] = [];
  for (const command of data.commands) {
    if (command.type !== CommandType.CHAT_INPUT) continue;
    const application = applications.get(command.applicationId) ?? null;
    if (!command.options.some(isGroupLike)) {
      entries.push(entryOf(command, application, command.options, [], command.description));
      continue;
    }
    for (const option of command.options) {
      if (option.type === CommandOptionType.SUB_COMMAND) {
        entries.push(
          entryOf(command, application, option.options ?? [], [option], option.description),
        );
      } else if (option.type === CommandOptionType.SUB_COMMAND_GROUP) {
        for (const sub of option.options ?? []) {
          if (sub.type !== CommandOptionType.SUB_COMMAND) continue;
          entries.push(
            entryOf(command, application, sub.options ?? [], [option, sub], sub.description),
          );
        }
      }
    }
  }
  const appName = (entry: CommandEntry): string => entry.application?.name ?? '';
  return entries.sort(
    (a, b) =>
      appName(a).localeCompare(appName(b)) ||
      a.command.applicationId.localeCompare(b.command.applicationId) ||
      a.displayName.localeCompare(b.displayName),
  );
}

/** Whether the list has more than one app: then each row says whose it is. */
export function hasSeveralApps(entries: readonly CommandEntry[]): boolean {
  const first = entries[0]?.command.applicationId;
  return entries.some((entry) => entry.command.applicationId !== first);
}

/** The longest thing the picker reads after the `/`: a command, a group and a subcommand. */
const SLASH_QUERY_MAX = 3 * 32 + 2;

/**
 * What's typed after the `/` that opens the picker, or null: only at the very start of the
 * composer, on one line, with the cursor at the end (a `/` in the middle of a sentence is text).
 * Spaces count, for the subcommands (`/config se`); `rankCommands` closes it when nothing matches.
 */
export function slashQuery(text: string, cursor: number): string | null {
  if (!text.startsWith('/') || cursor !== text.length) return null;
  const query = text.slice(1);
  if (query.length > SLASH_QUERY_MAX || /[\n\r]/.test(query)) return null;
  return query;
}

export interface RankedEntry {
  readonly entry: CommandEntry;
  /** The letters of `displayName` that match, to light them. */
  readonly ranges: readonly (readonly [number, number])[];
}

/** Without capitals or accents (`ró` finds `Marrón`), and the spaces as one. */
function normalized(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase().replace(/\s+/g, ' ');
}

/**
 * The rows that match what's typed after the `/`, best first: the name that starts with it,
 * then the bot's own name (`dado` while reading `dice`), then a word that starts with it (`set`
 * finds `config set`), then the name that contains it. In each group, the picker's order. With
 * nothing typed, all of them.
 */
export function rankCommands(entries: readonly CommandEntry[], query: string): RankedEntry[] {
  const typed = normalized(query.trimStart());
  if (typed === '') return entries.map((entry) => ({ entry, ranges: [] }));

  const groups: RankedEntry[][] = [[], [], [], []];
  for (const entry of entries) {
    const shown = normalized(entry.displayName);
    if (shown.startsWith(typed)) {
      groups[0]?.push({ entry, ranges: [[0, typed.length]] });
      continue;
    }
    if (normalized(entry.name).startsWith(typed)) {
      groups[1]?.push({ entry, ranges: [] });
      continue;
    }
    const word = shown.indexOf(` ${typed}`);
    if (word !== -1) {
      groups[2]?.push({ entry, ranges: [[word + 1, word + 1 + typed.length]] });
      continue;
    }
    const inside = typed.includes(' ') ? -1 : shown.indexOf(typed);
    if (inside !== -1) groups[3]?.push({ entry, ranges: [[inside, inside + typed.length]] });
  }
  return groups.flat();
}

// --- The editor ------------------------------------------------------------------------------

/** How a field is filled. */
export type FieldKind =
  | 'text'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'user'
  | 'channel'
  | 'role'
  | 'mentionable'
  | 'choice';

export function fieldKind(option: ChannelCommandOption): FieldKind {
  if (option.choices !== undefined && option.choices.length > 0) return 'choice';
  switch (option.type) {
    case CommandOptionType.INTEGER:
      return 'integer';
    case CommandOptionType.NUMBER:
      return 'number';
    case CommandOptionType.BOOLEAN:
      return 'boolean';
    case CommandOptionType.USER:
      return 'user';
    case CommandOptionType.CHANNEL:
      return 'channel';
    case CommandOptionType.ROLE:
      return 'role';
    case CommandOptionType.MENTIONABLE:
      return 'mentionable';
    default:
      return 'text';
  }
}

/** Whether the field is filled by choosing from a list (and not with what's typed). */
export function isPicked(kind: FieldKind): boolean {
  return kind !== 'text' && kind !== 'integer' && kind !== 'number';
}

/** What was chosen from a list: the value that's sent and what's seen in the field. */
export interface PickedValue {
  readonly value: string | number | boolean;
  readonly label: string;
}

export interface EditorField {
  /** The option's name, the bot's. */
  readonly name: string;
  /** What's seen in the field: what's typed, or the label of what was chosen. */
  readonly text: string;
  /** Chosen from a list (a person, a choice, an autocomplete suggestion); typing drops it. */
  readonly picked: PickedValue | null;
}

/** A problem, in the field it belongs to (`null`: the command's, like a missing subcommand). */
export interface EditorProblem {
  readonly code: CommandValueProblem['code'];
  readonly field: string | null;
}

export interface EditorState {
  /** The picker's row (`CommandEntry.key`). */
  readonly key: string;
  /** In their order: the required ones first, then the optional ones in the order added. */
  readonly fields: readonly EditorField[];
  /** The field with the focus, or -1 (a command without options). */
  readonly focus: number;
  readonly problem: EditorProblem | null;
}

export type EditorAction =
  | { readonly type: 'type'; readonly index: number; readonly text: string }
  | { readonly type: 'pick'; readonly index: number; readonly picked: PickedValue }
  | { readonly type: 'focus'; readonly index: number }
  | { readonly type: 'add'; readonly name: string }
  | { readonly type: 'remove'; readonly index: number }
  | { readonly type: 'problem'; readonly problem: EditorProblem | null };

/** The editor right after choosing a row: a field per required option, the first one focused. */
export function startEditor(entry: CommandEntry): EditorState {
  const fields = entry.options
    .filter((option) => option.required === true)
    .map((option) => ({ name: option.name, text: '', picked: null }));
  return { key: entry.key, fields, focus: fields.length > 0 ? 0 : -1, problem: null };
}

/** The optional options not added yet, in the command's order: the "+" buttons. */
export function optionalLeft(entry: CommandEntry, state: EditorState): ChannelCommandOption[] {
  const present = new Set(state.fields.map((field) => field.name));
  return entry.options.filter((option) => option.required !== true && !present.has(option.name));
}

export function optionOf(
  entry: CommandEntry,
  field: Pick<EditorField, 'name'>,
): ChannelCommandOption | undefined {
  return entry.options.find((option) => option.name === field.name);
}

function clearsProblem(state: EditorState, index: number): EditorProblem | null {
  const name = state.fields[index]?.name;
  return state.problem !== null && (state.problem.field === null || state.problem.field === name)
    ? null
    : state.problem;
}

/**
 * The editor's state machine. `required` says which fields can't be removed (the reducer
 * doesn't know the command): a required field is always there.
 */
export function editorReducer(
  state: EditorState,
  action: EditorAction,
  required: (name: string) => boolean,
): EditorState {
  switch (action.type) {
    case 'type': {
      const field = state.fields[action.index];
      if (field === undefined || (field.text === action.text && field.picked === null)) {
        return state;
      }
      return {
        ...state,
        fields: state.fields.map((item, index) =>
          index === action.index ? { ...item, text: action.text, picked: null } : item,
        ),
        problem: clearsProblem(state, action.index),
      };
    }
    case 'pick': {
      if (state.fields[action.index] === undefined) return state;
      const fields = state.fields.map((item, index) =>
        index === action.index
          ? { ...item, text: action.picked.label, picked: action.picked }
          : item,
      );
      // On to the next field still empty, as when pressing Tab; if there's none, it stays.
      const next = fields.findIndex(
        (item, index) => index > action.index && item.text === '' && item.picked === null,
      );
      return {
        ...state,
        fields,
        focus: next === -1 ? action.index : next,
        problem: clearsProblem(state, action.index),
      };
    }
    case 'focus':
      if (action.index === state.focus) return state;
      if (action.index < -1 || action.index >= state.fields.length) return state;
      return { ...state, focus: action.index };
    case 'add': {
      const existing = state.fields.findIndex((field) => field.name === action.name);
      if (existing !== -1) return { ...state, focus: existing };
      const fields = [...state.fields, { name: action.name, text: '', picked: null }];
      return { ...state, fields, focus: fields.length - 1 };
    }
    case 'remove': {
      const field = state.fields[action.index];
      if (field === undefined || required(field.name)) return state;
      const fields = state.fields.filter((_, index) => index !== action.index);
      return {
        ...state,
        fields,
        focus: Math.min(fields.length - 1, Math.max(0, action.index - 1)),
        problem: state.problem?.field === field.name ? null : state.problem,
      };
    }
    case 'problem': {
      const index =
        action.problem?.field == null
          ? -1
          : state.fields.findIndex((field) => field.name === action.problem?.field);
      return { ...state, problem: action.problem, focus: index === -1 ? state.focus : index };
    }
  }
}

/** A number as typed: with a comma or a point for the decimals, as each language writes them. */
export function parseNumber(text: string, integer: boolean): number | null {
  const trimmed = text.trim().replace(/\s/g, '');
  if (integer) return /^[-+]?\d+$/.test(trimmed) ? Number(trimmed) : null;
  if (!/^[-+]?(\d+([.,]\d*)?|[.,]\d+)$/.test(trimmed)) return null;
  const value = Number(trimmed.replace(',', '.'));
  return Number.isFinite(value) ? value : null;
}

/** A field's value as it's sent, `undefined` if it's empty, or the problem it has. */
function valueOf(
  option: ChannelCommandOption,
  field: EditorField,
): { value: string | number | boolean | undefined } | { problem: CommandValueProblem['code'] } {
  if (field.picked !== null) return { value: field.picked.value };
  const kind = fieldKind(option);
  if (field.text === '') return { value: undefined };
  switch (kind) {
    case 'text':
      return { value: field.text };
    case 'integer':
    case 'number': {
      const value = parseNumber(field.text, kind === 'integer');
      return value === null ? { problem: 'wrong_type' } : { value };
    }
    case 'choice':
      return { problem: 'not_a_choice' };
    default:
      // Typed but not chosen from the list: a person, a channel, a role or yes/no.
      return { problem: 'wrong_type' };
  }
}

/** The values inside the subcommand's path, as `POST /api/v1/interactions` takes them. */
function nest(
  path: readonly string[],
  options: InteractionOptionInput[],
): InteractionOptionInput[] {
  return path.reduceRight<InteractionOptionInput[]>(
    (inner, name) => [{ name, options: inner }],
    options,
  );
}

export type BuiltOptions =
  | { readonly ok: true; readonly options: InteractionOptionInput[] }
  | { readonly ok: false; readonly problem: EditorProblem };

/**
 * The options to send, checked: first what only the field can say (a number that isn't one, a
 * person typed but not chosen), then `validateCommandValues` against the command, the same as
 * the API will run. An empty field is left out (an optional one isn't sent; a required one is
 * "missing").
 */
export function buildOptions(entry: CommandEntry, state: EditorState): BuiltOptions {
  const options: InteractionOptionInput[] = [];
  for (const field of state.fields) {
    const option = optionOf(entry, field);
    if (option === undefined) continue;
    const result = valueOf(option, field);
    if ('problem' in result) {
      return { ok: false, problem: { code: result.problem, field: field.name } };
    }
    if (result.value !== undefined) options.push({ name: field.name, value: result.value });
  }
  const nested = nest(entry.path, options);
  const checked = validateCommandValues(entry.command, { options: nested });
  if (!checked.ok) return { ok: false, problem: problemOf(entry, checked.problem) };
  return { ok: true, options: nested };
}

/**
 * A problem of the API or of `validateCommandValues` (whose `path` starts at the command) in the
 * field it belongs to: the last name of the path, if it's one of the leaf's options.
 */
export function problemOf(entry: CommandEntry, problem: CommandValueProblem): EditorProblem {
  const last = problem.path.at(-1);
  const field =
    last !== undefined &&
    problem.path.length === entry.path.length + 1 &&
    entry.options.some((option) => option.name === last)
      ? last
      : null;
  return { code: problem.code, field };
}

/**
 * The options of an autocomplete request (`kind: 'autocomplete'`): the field being typed as the
 * focused one, with its partial text, and the others only if they're already valid (the bot
 * reads them to suggest; one half written would make the API refuse the whole request).
 */
export function autocompleteOptions(
  entry: CommandEntry,
  state: EditorState,
  index: number,
): InteractionOptionInput[] | null {
  const focused = state.fields[index];
  if (focused === undefined || optionOf(entry, focused)?.autocomplete !== true) return null;
  const options: InteractionOptionInput[] = [];
  for (const [at, field] of state.fields.entries()) {
    if (at === index) {
      options.push({ name: field.name, value: field.text, focused: true });
      continue;
    }
    const option = optionOf(entry, field);
    if (option === undefined) continue;
    const result = valueOf(option, field);
    if ('value' in result && result.value !== undefined) {
      options.push({ name: field.name, value: result.value });
    }
  }
  const nested = nest(entry.path, options);
  return validateCommandValues(entry.command, { options: nested }, 'autocomplete').ok
    ? nested
    : null;
}

/**
 * Whether a channel can go in a CHANNEL option: any, without `channelTypes`; with them, only
 * those (`COMMAND_CHANNEL_TYPE`). The API checks it again (`channelTypeAllowed`).
 */
export function channelFits(
  option: Pick<ChannelCommandOption, 'channelTypes'>,
  type: keyof typeof COMMAND_CHANNEL_TYPE,
): boolean {
  if (option.channelTypes === undefined || option.channelTypes.length === 0) return true;
  return option.channelTypes.includes(COMMAND_CHANNEL_TYPE[type]);
}

/** The choices that match what's typed (all of them with nothing typed), up to 25. */
export function matchingChoices<T extends { readonly name: string }>(
  choices: readonly T[],
  typed: string,
): T[] {
  const query = normalized(typed.trim());
  if (query === '') return choices.slice(0, 25);
  const starts = choices.filter((choice) => normalized(choice.name).startsWith(query));
  const contains = choices.filter(
    (choice) =>
      !normalized(choice.name).startsWith(query) && normalized(choice.name).includes(query),
  );
  return [...starts, ...contains].slice(0, 25);
}

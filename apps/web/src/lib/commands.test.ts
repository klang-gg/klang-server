import {
  CommandOptionType,
  CommandType,
  type ChannelCommand,
  type ChannelCommandOption,
  type ChannelCommands,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  autocompleteOptions,
  buildOptions,
  channelFits,
  commandEntries,
  editorReducer,
  fieldKind,
  hasSeveralApps,
  matchingChoices,
  optionalLeft,
  parseNumber,
  problemOf,
  rankCommands,
  slashQuery,
  startEditor,
  type CommandEntry,
  type EditorAction,
  type EditorState,
} from './commands.js';

let next = 1000;
function option(
  type: number,
  name: string,
  extra: Partial<ChannelCommandOption> = {},
): ChannelCommandOption {
  return { type, name, displayName: name, description: `The ${name}`, ...extra };
}

function command(
  name: string,
  options: ChannelCommandOption[],
  extra: Partial<ChannelCommand> = {},
): ChannelCommand {
  next += 1;
  return {
    id: String(next),
    applicationId: '1',
    guildId: null,
    type: CommandType.CHAT_INPUT,
    name,
    displayName: name,
    description: `Does ${name}`,
    options,
    nsfw: false,
    version: String(next + 50),
    ...extra,
  };
}

const dice = command(
  'dado',
  [
    option(CommandOptionType.INTEGER, 'caras', { required: true, minValue: 2, maxValue: 100 }),
    option(CommandOptionType.BOOLEAN, 'secreto'),
    option(CommandOptionType.STRING, 'motivo', { maxLength: 20 }),
  ],
  { displayName: 'dice', description: 'Rolls a die' },
);
const config = command('config', [
  option(CommandOptionType.SUB_COMMAND_GROUP, 'avisos', {
    options: [
      option(CommandOptionType.SUB_COMMAND, 'canal', {
        options: [
          option(CommandOptionType.CHANNEL, 'destino', { required: true, channelTypes: [0] }),
        ],
      }),
    ],
  }),
  option(CommandOptionType.SUB_COMMAND, 'ver'),
]);
const upload = command('subir', [
  option(CommandOptionType.ATTACHMENT, 'fichero', { required: true }),
]);
const optionalFile = command('nota', [
  option(CommandOptionType.STRING, 'texto', { required: true }),
  option(CommandOptionType.ATTACHMENT, 'adjunto'),
]);
const userCommand = command('Perfil', [], { type: CommandType.USER, description: '' });
const other = command('ping', [], { applicationId: '2' });

const data: ChannelCommands = {
  applications: [
    { id: '1', name: 'Dado', iconUrl: null },
    { id: '2', name: 'Alfa', iconUrl: null },
  ],
  commands: [dice, config, upload, optionalFile, userCommand, other],
};

function entry(name: string): CommandEntry {
  const found = commandEntries(data).find((item) => item.name === name);
  if (found === undefined) throw new Error(`no entry ${name}`);
  return found;
}

function run(state: EditorState, entryOf: CommandEntry, ...actions: EditorAction[]): EditorState {
  const required = (name: string) =>
    entryOf.options.find((item) => item.name === name)?.required === true;
  return actions.reduce((current, action) => editorReducer(current, action, required), state);
}

describe('the picker', () => {
  it('lists the slash commands, each subcommand on its own row, by app and name', () => {
    const entries = commandEntries(data);
    expect(entries.map((item) => item.name)).toEqual([
      // Alfa first (its name), then Dado's by their shown name.
      'ping',
      'config avisos canal',
      'config ver',
      'dado',
      'nota',
      'subir',
    ]);
    expect(entries.find((item) => item.name === 'dado')?.displayName).toBe('dice');
    expect(entries.find((item) => item.name === 'config avisos canal')?.path).toEqual([
      'avisos',
      'canal',
    ]);
    // User and message commands are right click › Apps, not the picker.
    expect(entries.some((item) => item.name === 'Perfil')).toBe(false);
    expect(hasSeveralApps(entries)).toBe(true);
  });

  it('a required file makes the command unusable; an optional one is only left out', () => {
    expect(entry('subir').needsFile).toBe(true);
    expect(entry('nota').needsFile).toBe(false);
    expect(entry('nota').options.map((item) => item.name)).toEqual(['texto']);
  });

  it('opens only with a / at the very start, on one line and with the cursor at the end', () => {
    expect(slashQuery('/', 1)).toBe('');
    expect(slashQuery('/di', 3)).toBe('di');
    expect(slashQuery('/config av', 10)).toBe('config av');
    expect(slashQuery('hola /di', 8)).toBeNull();
    expect(slashQuery('/di', 2)).toBeNull();
    expect(slashQuery('/di\nmore', 8)).toBeNull();
    expect(slashQuery('', 0)).toBeNull();
  });

  it('ranks what starts with it first, then the bot’s own name, a word, and what contains it', () => {
    const entries = commandEntries(data);
    const names = (query: string) => rankCommands(entries, query).map((item) => item.entry.name);
    expect(names('')).toHaveLength(entries.length);
    expect(names('di')).toEqual(['dado']);
    // The bot's name for it also finds it, while the person reads "dice".
    expect(names('dad')).toEqual(['dado']);
    expect(names('ver')).toEqual(['config ver']);
    expect(names('config av')).toEqual(['config avisos canal']);
    expect(names('ot')).toEqual(['nota']);
    expect(names('zzz')).toEqual([]);
    expect(rankCommands(entries, 'DI')[0]?.ranges).toEqual([[0, 2]]);
  });
});

describe('the editor', () => {
  it('starts with the required fields, the first one focused', () => {
    const state = startEditor(entry('dado'));
    expect(state.fields.map((field) => field.name)).toEqual(['caras']);
    expect(state.focus).toBe(0);
    expect(optionalLeft(entry('dado'), state).map((item) => item.name)).toEqual([
      'secreto',
      'motivo',
    ]);
    expect(startEditor(entry('config ver')).focus).toBe(-1);
  });

  it('adds and removes optional fields, never a required one', () => {
    const diceEntry = entry('dado');
    let state = run(startEditor(diceEntry), diceEntry, { type: 'add', name: 'motivo' });
    expect(state.fields.map((field) => field.name)).toEqual(['caras', 'motivo']);
    expect(state.focus).toBe(1);
    expect(run(state, diceEntry, { type: 'remove', index: 0 })).toBe(state);
    state = run(state, diceEntry, { type: 'remove', index: 1 });
    expect(state.fields.map((field) => field.name)).toEqual(['caras']);
    expect(state.focus).toBe(0);
  });

  it('typing drops what was chosen; choosing moves on to the next empty field', () => {
    const diceEntry = entry('dado');
    let state = run(
      startEditor(diceEntry),
      diceEntry,
      { type: 'add', name: 'secreto' },
      { type: 'add', name: 'motivo' },
      { type: 'focus', index: 1 },
      { type: 'pick', index: 1, picked: { value: true, label: 'Yes' } },
    );
    expect(state.fields[1]).toEqual({
      name: 'secreto',
      text: 'Yes',
      picked: { value: true, label: 'Yes' },
    });
    // On to the next empty one after it.
    expect(state.focus).toBe(2);
    state = run(state, diceEntry, { type: 'type', index: 1, text: 'Ye' });
    expect(state.fields[1]?.picked).toBeNull();
  });

  it('a problem goes to its field, and typing there clears it', () => {
    const diceEntry = entry('dado');
    let state = run(
      startEditor(diceEntry),
      diceEntry,
      { type: 'add', name: 'motivo' },
      { type: 'problem', problem: { code: 'missing_required', field: 'caras' } },
    );
    expect(state.focus).toBe(0);
    state = run(state, diceEntry, { type: 'type', index: 1, text: 'x' });
    expect(state.problem).not.toBeNull();
    state = run(state, diceEntry, { type: 'type', index: 0, text: '6' });
    expect(state.problem).toBeNull();
  });
});

describe('the values', () => {
  it('reads numbers as each language writes them', () => {
    expect(parseNumber('6', true)).toBe(6);
    expect(parseNumber(' -12 ', true)).toBe(-12);
    expect(parseNumber('6.5', true)).toBeNull();
    expect(parseNumber('6,5', false)).toBe(6.5);
    expect(parseNumber('.5', false)).toBe(0.5);
    expect(parseNumber('seis', false)).toBeNull();
    expect(parseNumber('', false)).toBeNull();
  });

  it('builds the options, nested in the subcommand, and checks them as the API does', () => {
    const diceEntry = entry('dado');
    const filled = run(startEditor(diceEntry), diceEntry, { type: 'type', index: 0, text: '6' });
    expect(buildOptions(diceEntry, filled)).toEqual({
      ok: true,
      options: [{ name: 'caras', value: 6 }],
    });

    const alertsEntry = entry('config avisos canal');
    const picked = run(startEditor(alertsEntry), alertsEntry, {
      type: 'pick',
      index: 0,
      picked: { value: '42', label: '#general' },
    });
    expect(buildOptions(alertsEntry, picked)).toEqual({
      ok: true,
      options: [
        {
          name: 'avisos',
          options: [{ name: 'canal', options: [{ name: 'destino', value: '42' }] }],
        },
      ],
    });
    expect(buildOptions(entry('config ver'), startEditor(entry('config ver')))).toEqual({
      ok: true,
      options: [{ name: 'ver', options: [] }],
    });
  });

  it('says what is wrong, in its field', () => {
    const diceEntry = entry('dado');
    const empty = startEditor(diceEntry);
    expect(buildOptions(diceEntry, empty)).toEqual({
      ok: false,
      problem: { code: 'missing_required', field: 'caras' },
    });
    const word = run(empty, diceEntry, { type: 'type', index: 0, text: 'seis' });
    expect(buildOptions(diceEntry, word)).toEqual({
      ok: false,
      problem: { code: 'wrong_type', field: 'caras' },
    });
    const big = run(empty, diceEntry, { type: 'type', index: 0, text: '500' });
    expect(buildOptions(diceEntry, big)).toEqual({
      ok: false,
      problem: { code: 'out_of_range', field: 'caras' },
    });
    // Typed but not chosen from the list.
    const yes = run(
      big,
      diceEntry,
      { type: 'type', index: 0, text: '6' },
      { type: 'add', name: 'secreto' },
      { type: 'type', index: 1, text: 'yes' },
    );
    expect(buildOptions(diceEntry, yes)).toEqual({
      ok: false,
      problem: { code: 'wrong_type', field: 'secreto' },
    });
    const long = run(
      yes,
      diceEntry,
      { type: 'remove', index: 1 },
      { type: 'add', name: 'motivo' },
      { type: 'type', index: 1, text: 'x'.repeat(21) },
    );
    expect(buildOptions(diceEntry, long)).toEqual({
      ok: false,
      problem: { code: 'too_long', field: 'motivo' },
    });
    // An empty optional field isn't sent.
    const blank = run(long, diceEntry, { type: 'type', index: 1, text: '' });
    expect(buildOptions(diceEntry, blank)).toEqual({
      ok: true,
      options: [{ name: 'caras', value: 6 }],
    });
  });

  it('puts the API’s problem in its field when it is one of the leaf’s', () => {
    const alertsEntry = entry('config avisos canal');
    expect(
      problemOf(alertsEntry, { code: 'unknown_reference', path: ['avisos', 'canal', 'destino'] }),
    ).toEqual({ code: 'unknown_reference', field: 'destino' });
    expect(problemOf(alertsEntry, { code: 'subcommand_required', path: ['avisos'] })).toEqual({
      code: 'subcommand_required',
      field: null,
    });
  });

  it('asks for suggestions with the focused field and only the valid others', () => {
    const search = command('buscar', [
      option(CommandOptionType.STRING, 'juego', { required: true, autocomplete: true }),
      option(CommandOptionType.INTEGER, 'nivel'),
    ]);
    const searchEntry = commandEntries({ applications: [], commands: [search] })[0];
    if (searchEntry === undefined) throw new Error('no entry');
    let state = run(
      startEditor(searchEntry),
      searchEntry,
      { type: 'type', index: 0, text: 'zel' },
      { type: 'add', name: 'nivel' },
      { type: 'type', index: 1, text: 'muy' },
    );
    expect(autocompleteOptions(searchEntry, state, 0)).toEqual([
      { name: 'juego', value: 'zel', focused: true },
    ]);
    state = run(state, searchEntry, { type: 'type', index: 1, text: '3' });
    expect(autocompleteOptions(searchEntry, state, 0)).toEqual([
      { name: 'juego', value: 'zel', focused: true },
      { name: 'nivel', value: 3 },
    ]);
    // A field without autocomplete asks for nothing.
    expect(autocompleteOptions(searchEntry, state, 1)).toBeNull();
  });

  it('knows how each field is filled, and which channels fit', () => {
    expect(fieldKind(option(CommandOptionType.STRING, 'a'))).toBe('text');
    expect(
      fieldKind(option(CommandOptionType.STRING, 'a', { choices: [{ name: 'x', value: 'x' }] })),
    ).toBe('choice');
    expect(fieldKind(option(CommandOptionType.MENTIONABLE, 'a'))).toBe('mentionable');
    expect(channelFits({ channelTypes: [0] }, 'text')).toBe(true);
    expect(channelFits({ channelTypes: [0] }, 'voice')).toBe(false);
    expect(channelFits({}, 'voice')).toBe(true);
    expect(
      matchingChoices([{ name: 'Azul' }, { name: 'Rojo' }, { name: 'Marrón' }], 'ro').map(
        (choice) => choice.name,
      ),
    ).toEqual(['Rojo', 'Marrón']);
  });
});

import {
  CommandOptionType,
  CommandType,
  ErrorCode,
  type ChannelCommand,
  type ChannelCommandOption,
  type ChannelCommands,
} from '@klang/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api, ApiRequestError } from './api.js';
import {
  autocompleteOptions,
  buildOptions,
  channelCandidates,
  channelFits,
  commandEntries,
  commandHint,
  commandProblem,
  contextCommandsOf,
  editorReducer,
  fieldKind,
  fieldList,
  hasSeveralApps,
  matchingChoices,
  mayHaveCommands,
  optionalLeft,
  parseNumber,
  personCandidates,
  pickerView,
  problemOf,
  rankCommands,
  referenceQuery,
  requestSuggestions,
  runContextCommand,
  sendCommand,
  sentenceValues,
  slashQuery,
  startEditor,
  type CommandEntry,
  type CommandRefusal,
  type EditorAction,
  type EditorState,
} from './commands.js';
import { useInteractions } from './interactions.js';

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

describe("the editor's panel", () => {
  const n = (value: number) => `#${String(value)}`;

  it('says what each field asks for, with its limits', () => {
    const caras = entry('dado').options[0];
    if (caras === undefined) throw new Error('no option');
    expect(commandHint(caras, 'integer')).toEqual({ key: 'integerRange', min: 2, max: 100 });
    expect(commandHint(option(CommandOptionType.NUMBER, 'x', { minValue: 0.5 }), 'number')).toEqual(
      { key: 'numberMin', min: 0.5 },
    );
    expect(commandHint(option(CommandOptionType.NUMBER, 'x'), 'number')).toEqual({
      key: 'number',
    });
    expect(commandHint(option(CommandOptionType.STRING, 'x', { maxLength: 20 }), 'text')).toEqual({
      key: 'textMax',
      count: 20,
    });
    // A minimum of 1 says nothing a required field doesn't already say.
    expect(
      commandHint(option(CommandOptionType.STRING, 'x', { minLength: 1, maxLength: 9 }), 'text'),
    ).toEqual({ key: 'textMax', count: 9 });
    expect(
      commandHint(option(CommandOptionType.STRING, 'x', { minLength: 3, maxLength: 9 }), 'text'),
    ).toEqual({ key: 'textRange', min: 3, max: 9 });
    expect(commandHint(option(CommandOptionType.USER, 'x'), 'user')).toEqual({ key: 'user' });
  });

  it('says what is wrong, by field', () => {
    const caras = option(CommandOptionType.INTEGER, 'caras', { minValue: 2, maxValue: 100 });
    expect(commandProblem({ code: 'missing_required', field: 'caras' }, caras)).toEqual({
      key: 'missing',
      name: 'caras',
    });
    expect(commandProblem({ code: 'wrong_type', field: 'caras' }, caras).key).toBe('integer');
    expect(commandProblem({ code: 'out_of_range', field: 'caras' }, caras)).toEqual({
      key: 'range',
      name: 'caras',
      min: 2,
      max: 100,
    });
    expect(
      commandProblem({ code: 'wrong_type', field: 'a' }, option(CommandOptionType.USER, 'a')).key,
    ).toBe('pick');
    expect(
      commandProblem({ code: 'too_long', field: 'a' }, option(CommandOptionType.STRING, 'a')),
    ).toEqual({ key: 'tooLong', name: 'a', count: 6000 });
    expect(commandProblem({ code: 'missing_required', field: null }, undefined)).toEqual({
      key: 'command',
    });
  });

  it('formats only the values a sentence has', () => {
    expect(sentenceValues({ key: 'range', name: 'a', min: 2, max: 100 }, n)).toEqual({
      name: 'a',
      min: '#2',
      max: '#100',
    });
    expect(sentenceValues({ key: 'textMax', count: 20 }, n)).toEqual({ count: 20 });
  });
});

describe("the picker's view", () => {
  const view = (over: Partial<Parameters<typeof pickerView>[0]>) =>
    pickerView({ loading: false, failed: false, entries: 3, ranked: 3, query: '', ...over });

  it('waits, lists, or says why there is nothing', () => {
    expect(view({ loading: true })).toEqual({ kind: 'loading' });
    expect(view({})).toEqual({ kind: 'list' });
    expect(view({ query: 'zz', ranked: 0 })).toEqual({ kind: 'message', message: 'nothing' });
    expect(view({ entries: 0, ranked: 0 })).toEqual({ kind: 'message', message: 'empty' });
    expect(view({ failed: true, ranked: 0 })).toEqual({ kind: 'message', message: 'failed' });
  });

  it('closes over text: a sentence after the slash, or anything without commands', () => {
    expect(view({ query: 'shrug and so on', ranked: 0 })).toEqual({ kind: 'hidden' });
    expect(view({ entries: 0, ranked: 0, query: 'x' })).toEqual({ kind: 'hidden' });
    expect(view({ failed: true, ranked: 0, query: 'x' })).toEqual({ kind: 'hidden' });
  });
});

describe("a field's list", () => {
  const field = (text: string) => ({ name: 'x', text, picked: null });
  const base = { references: null, autocomplete: null, yes: 'Yes', no: 'No' } as const;

  it('filters the choices and yes or no by what is typed', () => {
    const color = option(CommandOptionType.STRING, 'x', {
      choices: [
        { name: 'Azul', value: 'blue' },
        { name: 'Rojo', value: 'red' },
      ],
    });
    expect(fieldList({ ...base, option: color, field: field('ro') })).toEqual({
      kind: 'list',
      items: [{ key: 'choice:red', value: 'red', label: 'Rojo' }],
    });
    expect(fieldList({ ...base, option: color, field: field('zz') })).toEqual({
      kind: 'empty',
      free: false,
    });
    const flag = option(CommandOptionType.BOOLEAN, 'x');
    expect(fieldList({ ...base, option: flag, field: field('n') })).toEqual({
      kind: 'list',
      items: [{ key: 'false', value: false, label: 'No' }],
    });
  });

  it('waits for the people and the bot, and says when the bot has nothing', () => {
    const who = option(CommandOptionType.USER, 'x');
    expect(fieldList({ ...base, option: who, field: field('a') })).toEqual({ kind: 'waiting' });
    const game = option(CommandOptionType.STRING, 'x', { autocomplete: true });
    expect(fieldList({ ...base, option: game, field: field('ze') })).toEqual({ kind: 'waiting' });
    expect(fieldList({ ...base, option: game, field: field('ze'), autocomplete: [] })).toEqual({
      kind: 'empty',
      free: true,
    });
    expect(
      fieldList({
        ...base,
        option: game,
        field: field('ze'),
        autocomplete: [{ name: 'Zelda', value: 'zelda' }],
      }),
    ).toEqual({
      kind: 'list',
      items: [{ key: 'suggestion:zelda', value: 'zelda', label: 'Zelda' }],
    });
    // A plain text field has no list.
    expect(
      fieldList({ ...base, option: option(CommandOptionType.STRING, 'x'), field: field('a') }),
    ).toEqual({ kind: 'none' });
  });

  it('offers the people, roles and channels that fit', () => {
    expect(referenceQuery('@ana')).toBe('ana');
    expect(referenceQuery('#general')).toBe('general');
    const found = [
      { kind: 'user', id: '1', name: 'Ana' },
      { kind: 'role', id: '2', name: 'Mods' },
      { kind: 'everyone', id: 'everyone', name: 'everyone' },
    ] as const;
    expect(personCandidates('user', found).map((item) => item.label)).toEqual(['@Ana']);
    expect(personCandidates('role', found).map((item) => item.value)).toEqual(['2']);
    expect(personCandidates('mentionable', found).map((item) => item.key)).toEqual([
      'user:1',
      'role:2',
    ]);
    const channels = [
      { kind: 'channel', id: '5', name: 'general' },
      { kind: 'channel', id: '6', name: 'Lounge', voice: true },
    ] as const;
    expect(channelCandidates({ channelTypes: [0] }, channels).map((item) => item.label)).toEqual([
      '#general',
    ]);
    expect(channelCandidates(undefined, channels)).toHaveLength(2);
  });
});

describe('the Apps of a menu', () => {
  it('lists the user or the message commands, with their app', () => {
    const save = command('Save', [], { type: CommandType.MESSAGE, description: '' });
    const list: ChannelCommands = { ...data, commands: [...data.commands, save] };
    expect(contextCommandsOf(list, CommandType.MESSAGE)).toEqual([
      { command: save, application: { id: '1', name: 'Dado', iconUrl: null } },
    ]);
    expect(contextCommandsOf(list, CommandType.USER).map((item) => item.command.name)).toEqual([
      'Perfil',
    ]);
  });

  it('asks only where a bot can be: a server with one, or a DM with a bot', () => {
    const servers = [
      { id: '1', roles: [{}, { applicationId: '9' }] },
      { id: '2', roles: [{}] },
    ];
    expect(mayHaveCommands(servers, { guildId: '1', channelId: '3' })).toBe(true);
    expect(mayHaveCommands(servers, { guildId: '2', channelId: '3' })).toBe(false);
    expect(mayHaveCommands(servers, { guildId: '7', channelId: '3' })).toBe(true);
    expect(mayHaveCommands(servers, undefined)).toBe(false);
  });
});

describe('using a command', () => {
  const place = { guildId: '1', channelId: '3' };
  const invalidate = vi.fn(() => Promise.resolve());
  const queryClient = () =>
    ({ invalidateQueries: invalidate }) as unknown as Parameters<
      typeof sendCommand
    >[0]['queryClient'];

  beforeEach(() => {
    invalidate.mockClear();
    useInteractions.setState({
      pending: {},
      clicks: {},
      ephemeral: {},
      rows: {},
      autocomplete: null,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('paints its row at once and sends what the web sends', async () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ id: '77' });
    const dice = entry('dado');
    const state = run(startEditor(dice), dice, { type: 'type', index: 0, text: '6' });
    const built = buildOptions(dice, state);
    if (!built.ok) throw new Error('not built');
    sendCommand({
      entry: dice,
      place,
      options: built.options,
      nonce: 'n1',
      queryClient: queryClient(),
      onRefused: () => undefined,
    });
    expect(useInteractions.getState().pending['n1']).toMatchObject({
      channelId: '3',
      command: 'dice',
      phase: 'sending',
      application: { id: '1', name: 'Dado' },
    });
    expect(post).toHaveBeenCalledWith('/api/v1/interactions', {
      kind: 'command',
      commandId: dice.command.id,
      commandVersion: dice.command.version,
      channelId: '3',
      options: [{ name: 'caras', value: 6 }],
      nonce: 'n1',
    });
    await vi.waitFor(() => {
      expect(useInteractions.getState().pending['n1']?.id).toBe('77');
    });
  });

  it('brings the field back with what the API refused, and asks for a stale list again', async () => {
    const problem = { code: 'out_of_range', path: ['caras'] };
    vi.spyOn(api, 'post').mockRejectedValueOnce(
      new ApiRequestError(
        { code: ErrorCode.INVALID_COMMAND_VALUES, message: 'no', details: { problem } },
        400,
      ),
    );
    const refusals: CommandRefusal[] = [];
    const client = queryClient();
    sendCommand({
      entry: entry('dado'),
      place,
      options: [],
      nonce: 'n2',
      queryClient: client,
      onRefused: (refusal) => refusals.push(refusal),
    });
    await vi.waitFor(() => {
      expect(refusals).toHaveLength(1);
    });
    expect(refusals[0]?.problem).toEqual({ code: 'out_of_range', field: 'caras' });
    expect(useInteractions.getState().pending['n2']).toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();

    vi.spyOn(api, 'post').mockRejectedValueOnce(
      new ApiRequestError({ code: ErrorCode.COMMAND_OUTDATED, message: 'old' }, 400),
    );
    sendCommand({
      entry: entry('dado'),
      place,
      options: [],
      nonce: 'n3',
      queryClient: client,
      onRefused: (refusal) => refusals.push(refusal),
    });
    await vi.waitFor(() => {
      expect(refusals).toHaveLength(2);
    });
    expect(refusals[1]?.problem).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['commands', '1'] });
  });

  it('uses a message command on its target, with the row that names it', () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ id: '78' });
    const save = command('Save', [], { type: CommandType.MESSAGE, description: '' });
    runContextCommand({
      place,
      item: { command: save, application: undefined },
      targetId: '500',
      nonce: 'n4',
      queryClient: queryClient(),
      onError: () => undefined,
    });
    expect(useInteractions.getState().pending['n4']).toMatchObject({
      command: 'Save',
      contextMenu: true,
      application: { id: '1', name: '' },
    });
    expect(post).toHaveBeenCalledWith('/api/v1/interactions', {
      kind: 'command',
      commandId: save.id,
      commandVersion: save.version,
      channelId: '3',
      options: [],
      targetId: '500',
      nonce: 'n4',
    });
  });

  it('asks the bot for suggestions only when the field has autocomplete', () => {
    const post = vi.spyOn(api, 'post').mockResolvedValue({ id: '79' });
    const search = command('buscar', [
      option(CommandOptionType.STRING, 'juego', { required: true, autocomplete: true }),
    ]);
    const searchEntry = commandEntries({ applications: [], commands: [search] })[0];
    if (searchEntry === undefined) throw new Error('no entry');
    const state = run(startEditor(searchEntry), searchEntry, {
      type: 'type',
      index: 0,
      text: 'zel',
    });
    expect(requestSuggestions(searchEntry, state, '3', 'n5')).not.toBeNull();
    expect(useInteractions.getState().autocomplete).toEqual({ nonce: 'n5', result: 'waiting' });
    expect(post).toHaveBeenCalledWith('/api/v1/interactions', {
      kind: 'autocomplete',
      commandId: search.id,
      commandVersion: search.version,
      channelId: '3',
      options: [{ name: 'juego', value: 'zel', focused: true }],
      nonce: 'n5',
    });
    const dice = entry('dado');
    expect(requestSuggestions(dice, startEditor(dice), '3', 'n6')).toBeNull();
  });
});

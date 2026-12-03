import { describe, expect, it } from 'vitest';

import {
  channelCommandsSchema,
  channelTypeAllowed,
  CommandOptionType as T,
  commandAllowedIn,
  commandFullName,
  componentInteractionSchema,
  createInteractionSchema,
  DISCORD_LOCALES,
  DISCORD_LOCALES_OF,
  discordLocaleOf,
  interactionMetadataSchema,
  interactionRequestSchema,
  interactionsChannel,
  modalSubmitInteractionSchema,
  localized,
  meetsDefaultMemberPermissions,
  toChannelCommand,
  validateCommandValues,
  type CommandOption,
  type StoredCommand,
} from './commands.js';
import { LANGUAGES } from './languages.js';
import { Permission } from './permissions.js';

/** `/dado caras:6`, the acceptance's command (docs/07), with every kind of option around it. */
const DICE: StoredCommand = {
  id: '100',
  applicationId: '200',
  guildId: null,
  type: 1,
  name: 'dado',
  nameLocalizations: { 'en-US': 'dice', 'en-GB': 'die', ko: '주사위' },
  description: 'Tira un dado',
  descriptionLocalizations: { 'en-GB': 'Roll a die', 'es-419': 'Lanza un dado' },
  options: [
    {
      type: T.INTEGER,
      name: 'caras',
      nameLocalizations: { 'en-US': 'sides' },
      description: 'Cuántas caras',
      required: true,
      minValue: 2,
      maxValue: 100,
    },
    {
      type: T.STRING,
      name: 'color',
      description: 'De qué color',
      choices: [
        { name: 'Rojo', nameLocalizations: { 'en-US': 'Red' }, value: 'red' },
        { name: 'Azul', value: 'blue' },
      ],
    },
    { type: T.STRING, name: 'nota', description: 'Una nota', minLength: 2, maxLength: 5 },
    { type: T.STRING, name: 'buscar', description: 'Buscar', autocomplete: true },
    { type: T.BOOLEAN, name: 'secreto', description: 'Solo para ti' },
    { type: T.NUMBER, name: 'peso', description: 'Peso', minValue: -1.5 },
    { type: T.USER, name: 'para', description: 'Para quién' },
    { type: T.CHANNEL, name: 'canal', description: 'Dónde', channelTypes: [0, 11] },
    { type: T.ROLE, name: 'rol', description: 'Rol' },
    { type: T.MENTIONABLE, name: 'alguien', description: 'Alguien' },
    { type: T.ATTACHMENT, name: 'fichero', description: 'Un fichero' },
  ],
  defaultMemberPermissions: null,
  contexts: null,
  nsfw: false,
  version: '300',
};

/** `/config set clave valor` and `/config reset`, inside a group, and `/ping` alone. */
const CONFIG: StoredCommand = {
  ...DICE,
  id: '101',
  name: 'config',
  nameLocalizations: null,
  descriptionLocalizations: null,
  options: [
    {
      type: T.SUB_COMMAND_GROUP,
      name: 'ajustes',
      description: 'Ajustes',
      options: [
        {
          type: T.SUB_COMMAND,
          name: 'set',
          description: 'Cambia uno',
          options: [{ type: T.STRING, name: 'clave', description: 'Clave', required: true }],
        },
      ],
    },
    { type: T.SUB_COMMAND, name: 'reset', description: 'Vuelve al principio' },
  ],
};

const USER_COMMAND: StoredCommand = {
  ...DICE,
  id: '102',
  type: 2,
  name: 'Report user',
  description: '',
  descriptionLocalizations: null,
  nameLocalizations: null,
  options: [],
};

const ok = (result: ReturnType<typeof validateCommandValues>) => {
  if (!result.ok) throw new Error(`expected ok, got ${result.problem.code}`);
  return result.values;
};
const problemOf = (result: ReturnType<typeof validateCommandValues>) =>
  result.ok ? null : result.problem;

describe('locales', () => {
  it('Discord has 32 locales and each of our languages reads at least one', () => {
    expect(DISCORD_LOCALES).toHaveLength(32);
    for (const language of LANGUAGES) {
      expect(DISCORD_LOCALES_OF[language].length).toBeGreaterThan(0);
      for (const locale of DISCORD_LOCALES_OF[language]) expect(DISCORD_LOCALES).toContain(locale);
    }
  });

  it('a person goes out with their language as a Discord locale', () => {
    expect(discordLocaleOf('es')).toBe('es-ES');
    expect(discordLocaleOf('en')).toBe('en-US');
    expect(discordLocaleOf('pt-BR')).toBe('pt-BR');
    expect(discordLocaleOf('ja')).toBe('ja');
  });

  it('reads the first translation of the language, then the next, then the default', () => {
    expect(localized('dado', { 'en-US': 'dice', 'en-GB': 'die' }, 'en')).toBe('dice');
    expect(localized('dado', { 'en-GB': 'die' }, 'en')).toBe('die');
    expect(localized('Tira', { 'es-419': 'Lanza' }, 'es')).toBe('Lanza');
    expect(localized('dado', { ko: '주사위' }, 'ja')).toBe('dado');
    expect(localized('dado', null, 'en')).toBe('dado');
    // An empty translation doesn't hide the default.
    expect(localized('dado', { 'en-US': '' }, 'en')).toBe('dado');
  });
});

describe('toChannelCommand', () => {
  it('localizes the command, its options and choices, and keeps the canonical names', () => {
    const shown = toChannelCommand(DICE, 'en');
    expect(shown.name).toBe('dado');
    expect(shown.displayName).toBe('dice');
    expect(shown.description).toBe('Roll a die');
    expect(shown.options[0]).toEqual({
      type: T.INTEGER,
      name: 'caras',
      displayName: 'sides',
      description: 'Cuántas caras',
      required: true,
      minValue: 2,
      maxValue: 100,
    });
    expect(shown.options[1]?.choices).toEqual([
      { name: 'Red', value: 'red' },
      { name: 'Azul', value: 'blue' },
    ]);
    // Korean is kept for the bot, and nobody here reads it.
    expect(JSON.stringify(toChannelCommand(DICE, 'ja'))).not.toContain('주사위');
  });

  it('is what the channel list carries, and nested options go through', () => {
    const parsed = channelCommandsSchema.parse({
      applications: [{ id: '200', name: 'Dado', iconUrl: null }],
      commands: [toChannelCommand(DICE, 'es'), toChannelCommand(CONFIG, 'es')],
    });
    expect(parsed.commands[1]?.options[0]?.options?.[0]?.options?.[0]?.name).toBe('clave');
  });
});

describe('who can use it: default_member_permissions (docs/04)', () => {
  const SEND = Permission.SEND_MESSAGES;
  const MANAGE = Permission.MANAGE_MESSAGES;

  it('null is everyone', () => {
    expect(meetsDefaultMemberPermissions(null, 0n)).toBe(true);
  });

  it('zero is only administrators', () => {
    expect(meetsDefaultMemberPermissions(0n, SEND | MANAGE)).toBe(false);
    expect(meetsDefaultMemberPermissions(0n, Permission.ADMINISTRATOR)).toBe(true);
  });

  it('a bitfield needs every bit, and ADMINISTRATOR always meets it', () => {
    expect(meetsDefaultMemberPermissions(SEND | MANAGE, SEND)).toBe(false);
    expect(meetsDefaultMemberPermissions(SEND | MANAGE, SEND | MANAGE)).toBe(true);
    expect(meetsDefaultMemberPermissions(MANAGE, Permission.ADMINISTRATOR)).toBe(true);
  });

  it('contexts: servers and the DM with the bot by default; a list, only those', () => {
    expect(commandAllowedIn(null, 'guild')).toBe(true);
    expect(commandAllowedIn(null, 'bot_dm')).toBe(true);
    expect(commandAllowedIn([0], 'bot_dm')).toBe(false);
    expect(commandAllowedIn([1, 2], 'guild')).toBe(false);
  });
});

describe('validateCommandValues', () => {
  it('accepts the acceptance command and types its values', () => {
    const values = ok(validateCommandValues(DICE, { options: [{ name: 'caras', value: 6 }] }));
    expect(values.options).toEqual([{ name: 'caras', type: T.INTEGER, value: 6 }]);
    expect(values.path).toEqual([]);
    expect(values.focused).toBeNull();
  });

  it('every type, with its references to resolve', () => {
    const values = ok(
      validateCommandValues(DICE, {
        options: [
          { name: 'caras', value: 100 },
          { name: 'color', value: 'blue' },
          { name: 'nota', value: 'hola' },
          { name: 'secreto', value: false },
          { name: 'peso', value: -1.5 },
          { name: 'para', value: '7' },
          { name: 'canal', value: '8' },
          { name: 'rol', value: '9' },
          { name: 'alguien', value: '10' },
        ],
      }),
    );
    expect(values.options.map((option) => option.type)).toEqual([4, 3, 3, 5, 10, 6, 7, 8, 9]);
    expect(values.references.map((ref) => [ref.id, ref.type])).toEqual([
      ['7', T.USER],
      ['8', T.CHANNEL],
      ['9', T.ROLE],
      ['10', T.MENTIONABLE],
    ]);
  });

  it.each([
    [
      'an unknown option',
      [
        { name: 'caras', value: 6 },
        { name: 'trampa', value: 1 },
      ],
      'unknown_option',
    ],
    [
      'a repeated one',
      [
        { name: 'caras', value: 6 },
        { name: 'caras', value: 7 },
      ],
      'duplicate_option',
    ],
    ['a missing required one', [{ name: 'color', value: 'red' }], 'missing_required'],
    ['a string for an integer', [{ name: 'caras', value: '6' }], 'wrong_type'],
    ['a decimal for an integer', [{ name: 'caras', value: 6.5 }], 'wrong_type'],
    ['below the minimum', [{ name: 'caras', value: 1 }], 'out_of_range'],
    ['above the maximum', [{ name: 'caras', value: 101 }], 'out_of_range'],
    [
      'a number beyond 2^53',
      [
        { name: 'caras', value: 6 },
        { name: 'peso', value: 2 ** 54 },
      ],
      'out_of_range',
    ],
    [
      'not one of the choices',
      [
        { name: 'caras', value: 6 },
        { name: 'color', value: 'green' },
      ],
      'not_a_choice',
    ],
    [
      'too short',
      [
        { name: 'caras', value: 6 },
        { name: 'nota', value: 'a' },
      ],
      'too_short',
    ],
    [
      'too long',
      [
        { name: 'caras', value: 6 },
        { name: 'nota', value: 'abcdef' },
      ],
      'too_long',
    ],
    [
      'an empty string',
      [
        { name: 'caras', value: 6 },
        { name: 'buscar', value: '' },
      ],
      'too_short',
    ],
    [
      'a non-id user',
      [
        { name: 'caras', value: 6 },
        { name: 'para', value: 'ana' },
      ],
      'wrong_type',
    ],
    [
      'a string for a boolean',
      [
        { name: 'caras', value: 6 },
        { name: 'secreto', value: 'true' },
      ],
      'wrong_type',
    ],
    [
      'a file (0.0.27)',
      [
        { name: 'caras', value: 6 },
        { name: 'fichero', value: '1' },
      ],
      'unsupported_type',
    ],
    ['a value without a value', [{ name: 'caras' }], 'wrong_type'],
    ['options inside a value', [{ name: 'caras', value: 6, options: [] }], 'wrong_type'],
    ['focused outside autocomplete', [{ name: 'caras', value: 6, focused: true }], 'wrong_type'],
  ] as const)('refuses %s', (_label, options, code) => {
    expect(problemOf(validateCommandValues(DICE, { options: options as never }))?.code).toBe(code);
  });

  it('says where the problem is', () => {
    expect(
      problemOf(validateCommandValues(DICE, { options: [{ name: 'caras', value: 1 }] })),
    ).toEqual({ code: 'out_of_range', path: ['caras'] });
  });

  it('counts characters, not UTF-16 units', () => {
    // Five emojis are five characters, though ten units.
    const values = validateCommandValues(DICE, {
      options: [
        { name: 'caras', value: 6 },
        { name: 'nota', value: '😀😀😀😀😀' },
      ],
    });
    expect(values.ok).toBe(true);
  });

  describe('subcommands', () => {
    it('one subcommand, or one group with one subcommand, and the path', () => {
      const reset = ok(validateCommandValues(CONFIG, { options: [{ name: 'reset' }] }));
      expect(reset.path).toEqual(['reset']);
      expect(reset.options).toEqual([{ name: 'reset', type: T.SUB_COMMAND, options: [] }]);

      const set = ok(
        validateCommandValues(CONFIG, {
          options: [
            {
              name: 'ajustes',
              options: [{ name: 'set', options: [{ name: 'clave', value: 'idioma' }] }],
            },
          ],
        }),
      );
      expect(set.path).toEqual(['ajustes', 'set']);
      expect(commandFullName(CONFIG.name, set.path)).toBe('config ajustes set');
      expect(set.options[0]?.options?.[0]?.options?.[0]).toEqual({
        name: 'clave',
        type: T.STRING,
        value: 'idioma',
      });
    });

    it.each([
      ['nothing', []],
      ['two at once', [{ name: 'reset' }, { name: 'ajustes', options: [] }]],
      ['an empty group', [{ name: 'ajustes', options: [] }]],
      ['a value on a subcommand', [{ name: 'reset', value: 1 }]],
    ] as const)('refuses %s', (_label, options) => {
      const problem = problemOf(validateCommandValues(CONFIG, { options: options as never }));
      expect(problem).not.toBeNull();
    });

    it('the required ones inside a subcommand still count', () => {
      expect(
        problemOf(
          validateCommandValues(CONFIG, {
            options: [{ name: 'ajustes', options: [{ name: 'set', options: [] }] }],
          }),
        ),
      ).toEqual({ code: 'missing_required', path: ['ajustes', 'set', 'clave'] });
    });
  });

  describe('user and message commands', () => {
    it('need a target and take no options', () => {
      expect(validateCommandValues(USER_COMMAND, { options: [], targetId: '5' }).ok).toBe(true);
      expect(problemOf(validateCommandValues(USER_COMMAND, { options: [] }))?.code).toBe(
        'target_required',
      );
      expect(
        problemOf(
          validateCommandValues(USER_COMMAND, {
            options: [{ name: 'x', value: 1 }],
            targetId: '5',
          }),
        )?.code,
      ).toBe('unknown_option');
      expect(
        problemOf(
          validateCommandValues(USER_COMMAND, { options: [], targetId: '5' }, 'autocomplete'),
        )?.code,
      ).toBe('not_autocomplete');
    });

    it('a slash command takes no target', () => {
      expect(
        problemOf(
          validateCommandValues(DICE, { options: [{ name: 'caras', value: 6 }], targetId: '5' }),
        )?.code,
      ).toBe('unexpected_target');
    });
  });

  describe('autocomplete', () => {
    it('one focused option with autocomplete; its partial text is not checked; required may miss', () => {
      const values = ok(
        validateCommandValues(
          DICE,
          { options: [{ name: 'buscar', value: '', focused: true }] },
          'autocomplete',
        ),
      );
      expect(values.focused?.option.name).toBe('buscar');
      expect(values.options).toEqual([
        { name: 'buscar', type: T.STRING, value: '', focused: true },
      ]);
    });

    it('refuses no focused option, two, or one without autocomplete', () => {
      expect(
        problemOf(
          validateCommandValues(DICE, { options: [{ name: 'caras', value: 6 }] }, 'autocomplete'),
        )?.code,
      ).toBe('focused_required');
      expect(
        problemOf(
          validateCommandValues(
            DICE,
            {
              options: [
                { name: 'buscar', value: 'a', focused: true },
                { name: 'nota', value: 'ab', focused: true },
              ],
            },
            'autocomplete',
          ),
        )?.code,
      ).toBe('focused_required');
      expect(
        problemOf(
          validateCommandValues(
            DICE,
            { options: [{ name: 'caras', value: 6, focused: true }] },
            'autocomplete',
          ),
        )?.code,
      ).toBe('not_autocomplete');
    });
  });

  it('channel types: any without a list, only the listed ones with it', () => {
    const any: Pick<CommandOption, 'channelTypes'> = {};
    expect(channelTypeAllowed(any, 'voice')).toBe(true);
    const listed = { channelTypes: [0, 11] };
    expect(channelTypeAllowed(listed, 'text')).toBe(true);
    expect(channelTypeAllowed(listed, 'thread')).toBe(true);
    expect(channelTypeAllowed(listed, 'voice')).toBe(false);
    // Only announcements (5): nothing in Klang is one.
    expect(channelTypeAllowed({ channelTypes: [5] }, 'text')).toBe(false);
  });
});

describe('the body of POST /api/v1/interactions', () => {
  it('a command, an autocomplete, and options default to none', () => {
    const command = createInteractionSchema.parse({
      kind: 'command',
      commandId: '100',
      commandVersion: '300',
      channelId: '1',
      options: [{ name: 'caras', value: 6 }],
      nonce: 'abc',
    });
    expect(command.kind).toBe('command');
    const user = createInteractionSchema.parse({
      kind: 'command',
      commandId: '102',
      commandVersion: '300',
      channelId: '1',
      targetId: '5',
    });
    expect(user.options).toEqual([]);
    const autocomplete = createInteractionSchema.parse({
      kind: 'autocomplete',
      commandId: '100',
      commandVersion: '300',
      channelId: '1',
      options: [{ name: 'buscar', value: 'ro', focused: true }],
    });
    expect(autocomplete.kind).toBe('autocomplete');
  });

  it('refuses what is not a body', () => {
    for (const body of [
      {},
      { kind: 'other', commandId: '1', commandVersion: '1', channelId: '1' },
      { kind: 'command', commandId: 'x', commandVersion: '1', channelId: '1' },
      { kind: 'command', commandId: '1', commandVersion: '1', channelId: '1', nonce: '' },
      {
        kind: 'command',
        commandId: '1',
        commandVersion: '1',
        channelId: '1',
        options: Array.from({ length: 26 }, (_, i) => ({ name: `o${String(i)}`, value: 1 })),
      },
    ]) {
      expect(createInteractionSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it('interaction metadata and the bot gateway channel', () => {
    expect(
      interactionMetadataSchema.parse({ id: '1', type: 2, userId: '2', name: 'config set' }),
    ).toEqual({ id: '1', type: 2, userId: '2', name: 'config set' });
    expect(interactionsChannel(42n)).toBe('app:42:interactions');
    expect(interactionsChannel('42')).toBe('app:42:interactions');
  });
});

describe('pressing a component and sending a modal (0.0.27)', () => {
  const click = {
    kind: 'component',
    channelId: '10',
    messageId: '11',
    customId: 'role:red',
    componentType: 2,
    nonce: 'tab-1',
  };

  it('a button or a select of a message, with the values chosen', () => {
    expect(componentInteractionSchema.parse(click)).toEqual(click);
    const choose = { ...click, componentType: 3, values: ['red', 'blue'], ephemeral: true };
    expect(componentInteractionSchema.parse(choose)).toEqual(choose);
    expect(componentInteractionSchema.safeParse({ ...click, componentType: 4 }).success).toBe(
      false,
    );
    expect(componentInteractionSchema.safeParse({ ...click, customId: '' }).success).toBe(false);
    expect(
      componentInteractionSchema.safeParse({ ...click, customId: 'x'.repeat(101) }).success,
    ).toBe(false);
    expect(
      componentInteractionSchema.safeParse({ ...click, values: Array(26).fill('a') }).success,
    ).toBe(false);
    expect(componentInteractionSchema.safeParse({ ...click, messageId: 'x' }).success).toBe(false);
  });

  it('a modal: the interaction it answers and up to 5 fields', () => {
    const submit = {
      kind: 'modal_submit',
      interactionId: '12',
      fields: [
        { customId: 'name', value: 'Ana' },
        { customId: 'who', values: ['13'] },
      ],
    };
    expect(modalSubmitInteractionSchema.parse(submit)).toEqual(submit);
    const six = Array.from({ length: 6 }, (_, n) => ({ customId: `f${String(n)}`, value: '' }));
    expect(modalSubmitInteractionSchema.safeParse({ ...submit, fields: six }).success).toBe(false);
  });

  it('the route’s whole body: the four kinds', () => {
    const kinds = [
      { kind: 'command', commandId: '1', commandVersion: '2', channelId: '3' },
      { kind: 'autocomplete', commandId: '1', commandVersion: '2', channelId: '3' },
      click,
      { kind: 'modal_submit', interactionId: '12', fields: [] },
    ];
    for (const body of kinds) {
      expect(interactionRequestSchema.safeParse(body).success, body.kind).toBe(true);
    }
    expect(interactionRequestSchema.safeParse({ ...click, kind: 'other' }).success).toBe(false);
    // The 0.0.26 route still reads only the first two.
    expect(createInteractionSchema.safeParse(click).success).toBe(false);
  });
});

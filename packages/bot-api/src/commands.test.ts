import {
  CommandOptionType as T,
  DISCORD_LOCALES,
  DiscordPermission,
  Permission,
  type StoredCommand,
} from '@klang/shared';
import { Locale, type APIApplicationCommand } from 'discord-api-types/v10';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  apiCommandInputSchema,
  apiCommandListSchema,
  defaultMemberPermissionsFromApi,
  defaultMemberPermissionsToApi,
  discordLocaleFromHeader,
  listCommandsQuerySchema,
  sameCommand,
  toApiCommand,
  toApiCommandPermissions,
  toListedApiCommand,
  type CommandInput,
} from './commands.js';
import { compatId } from './ids.js';
import { parseApiInput } from './schemas.js';

const D = DiscordPermission;
const K = Permission;

/** What discord.js 14 sends for `/dado caras:6` (`SlashCommandBuilder#toJSON`, undefined dropped). */
const DISCORD_JS_DICE = {
  type: 1,
  name: 'dado',
  name_localizations: { 'en-US': 'dice', ko: '주사위' },
  description: 'Tira un dado',
  description_localizations: { 'en-US': 'Roll a die' },
  options: [
    {
      type: 4,
      name: 'caras',
      description: 'Cuántas caras',
      required: true,
      min_value: 2,
      max_value: 100,
    },
  ],
  contexts: [0, 1],
  integration_types: [0],
};

/** What discord.py 2 sends for the same (`app_commands.Command.to_dict`): empty maps, falses. */
const DISCORD_PY_DICE = {
  type: 1,
  name: 'dado',
  description: 'Tira un dado',
  name_localizations: {},
  description_localizations: {},
  nsfw: false,
  dm_permission: true,
  default_member_permissions: null,
  options: [
    {
      type: 4,
      name: 'caras',
      description: 'Cuántas caras',
      name_localizations: {},
      description_localizations: {},
      required: true,
      min_value: 2,
      max_value: 100,
      autocomplete: false,
      choices: [],
    },
    {
      type: 3,
      name: 'color',
      description: 'Color',
      name_localizations: {},
      description_localizations: {},
      required: false,
      autocomplete: false,
      choices: [
        { name: 'Rojo', value: 'red', name_localizations: { 'en-US': 'Red' } },
        { name: 'Azul', value: 'blue', name_localizations: {} },
      ],
    },
  ],
};

function parsed(body: unknown): CommandInput {
  const result = parseApiInput(apiCommandInputSchema, body);
  if (!result.ok) throw new Error(JSON.stringify(result.error.body));
  return result.data;
}

/** The Discord `errors` paths of a refused body, as `a.b.c`. */
function errorPaths(
  schema: typeof apiCommandInputSchema | typeof apiCommandListSchema,
  body: unknown,
) {
  const result = parseApiInput(schema, body);
  if (result.ok) return [];
  expect(result.error.status).toBe(400);
  expect(result.error.body.code).toBe(50035);
  const paths: string[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '_errors') paths.push(path.join('.'));
      else walk(value, [...path, key]);
    }
  };
  walk((result.error.body as { errors?: unknown }).errors, []);
  return paths;
}

function stored(input: CommandInput, extra: Partial<StoredCommand> = {}): StoredCommand {
  return {
    id: '1000',
    applicationId: '2000',
    guildId: null,
    type: input.type,
    name: input.name,
    nameLocalizations: input.nameLocalizations,
    description: input.description,
    descriptionLocalizations: input.descriptionLocalizations,
    options: input.options,
    defaultMemberPermissions: input.defaultMemberPermissions,
    contexts: input.contexts,
    nsfw: input.nsfw,
    version: '3000',
    ...extra,
  };
}

describe('locales', () => {
  it('our list is Discord’s, as discord-api-types has it', () => {
    expect([...DISCORD_LOCALES].sort()).toEqual(Object.values(Locale).sort());
  });
});

describe('apiCommandInputSchema: what the libraries send', () => {
  it('discord.js: the acceptance command, every locale kept', () => {
    const input = parsed(DISCORD_JS_DICE);
    expect(input).toEqual({
      type: 1,
      name: 'dado',
      nameLocalizations: { 'en-US': 'dice', ko: '주사위' },
      description: 'Tira un dado',
      descriptionLocalizations: { 'en-US': 'Roll a die' },
      options: [
        {
          type: T.INTEGER,
          name: 'caras',
          description: 'Cuántas caras',
          required: true,
          minValue: 2,
          maxValue: 100,
        },
      ],
      defaultMemberPermissions: null,
      contexts: [0, 1],
      nsfw: false,
    });
  });

  it('discord.py: empty maps and falses are nothing', () => {
    const input = parsed(DISCORD_PY_DICE);
    expect(input.nameLocalizations).toBeNull();
    expect(input.options[0]).toEqual({
      type: T.INTEGER,
      name: 'caras',
      description: 'Cuántas caras',
      required: true,
      minValue: 2,
      maxValue: 100,
    });
    expect(input.options[1]?.choices).toEqual([
      { name: 'Rojo', nameLocalizations: { 'en-US': 'Red' }, value: 'red' },
      { name: 'Azul', value: 'blue' },
    ]);
    expect(input.contexts).toBeNull();
  });

  it('dm_permission: false is “not in DMs”', () => {
    expect(
      parsed({ ...DISCORD_JS_DICE, contexts: undefined, dm_permission: false }).contexts,
    ).toEqual([0]);
  });

  it('subcommands and groups, nested as Discord allows', () => {
    const input = parsed({
      name: 'config',
      description: 'Config',
      options: [
        {
          type: 2,
          name: 'ajustes',
          description: 'Ajustes',
          options: [
            {
              type: 1,
              name: 'set',
              description: 'Set',
              options: [{ type: 3, name: 'clave', description: 'Clave', required: true }],
            },
          ],
        },
        { type: 1, name: 'reset', description: 'Reset' },
      ],
    });
    expect(input.options[0]?.options?.[0]?.options?.[0]?.name).toBe('clave');
    expect(input.options[1]).toEqual({ type: T.SUB_COMMAND, name: 'reset', description: 'Reset' });
  });

  it('user and message commands: free names, no description, no options', () => {
    const input = parsed({ type: 2, name: 'Report user', description: '' });
    expect(input).toMatchObject({ type: 2, name: 'Report user', description: '', options: [] });
    expect(parsed({ type: 3, name: 'Traducir' }).description).toBe('');
  });

  it('names in any script, lowercase', () => {
    expect(parsed({ name: 'サイコロ', description: 'x' }).name).toBe('サイコロ');
    expect(parsed({ name: 'кубик_2', description: 'x' }).name).toBe('кубик_2');
  });
});

describe('apiCommandInputSchema: what Discord refuses', () => {
  const option = (extra: Record<string, unknown>) => ({
    name: 'dado',
    description: 'Tira',
    options: [{ type: 3, name: 'x', description: 'x', ...extra }],
  });

  it.each([
    ['upper case in a slash name', { name: 'Dado', description: 'x' }, ['name']],
    ['a space in a slash name', { name: 'tira dado', description: 'x' }, ['name']],
    ['a name too long', { name: 'a'.repeat(33), description: 'x' }, ['name']],
    ['no description', { name: 'dado' }, ['description']],
    ['a description too long', { name: 'dado', description: 'x'.repeat(101) }, ['description']],
    [
      'an unknown locale',
      { name: 'dado', description: 'x', name_localizations: { xx: 'a' } },
      ['name_localizations'],
    ],
    [
      'a bad localized name',
      { name: 'dado', description: 'x', name_localizations: { fr: 'Dé' } },
      ['name_localizations.fr'],
    ],
    [
      'a description on a user command',
      { type: 2, name: 'Report', description: 'x' },
      ['description'],
    ],
    [
      'options on a message command',
      { type: 3, name: 'Report', options: [{ type: 3, name: 'x', description: 'x' }] },
      ['options'],
    ],
    ['an entry point command', { type: 4, name: 'launch', description: 'x' }, ['type']],
    [
      '26 options',
      {
        name: 'dado',
        description: 'x',
        options: Array.from({ length: 26 }, (_, i) => ({
          type: 5,
          name: `o${String(i)}`,
          description: 'x',
        })),
      },
      ['options'],
    ],
    [
      '26 choices',
      option({
        choices: Array.from({ length: 26 }, (_, i) => ({
          name: `c${String(i)}`,
          value: `v${String(i)}`,
        })),
      }),
      ['options.0.choices'],
    ],
    [
      'a number choice on text',
      option({ choices: [{ name: 'a', value: 1 }] }),
      ['options.0.choices.0.value'],
    ],
    [
      'a decimal choice on an integer',
      option({ type: 4, choices: [{ name: 'a', value: 1.5 }] }),
      ['options.0.choices.0.value'],
    ],
    [
      'choices on a boolean',
      option({ type: 5, choices: [{ name: 'a', value: 'b' }] }),
      ['options.0.choices'],
    ],
    [
      'choices and autocomplete',
      option({ autocomplete: true, choices: [{ name: 'a', value: 'b' }] }),
      ['options.0.autocomplete'],
    ],
    ['autocomplete on a user', option({ type: 6, autocomplete: true }), ['options.0.autocomplete']],
    ['min above max', option({ type: 4, min_value: 5, max_value: 1 }), ['options.0.min_value']],
    ['a decimal bound on an integer', option({ type: 4, min_value: 1.5 }), ['options.0.min_value']],
    ['a bound beyond 2^53', option({ type: 10, max_value: 2 ** 54 }), ['options.0.max_value']],
    ['a range on text', option({ min_value: 1 }), ['options.0.min_value']],
    ['a length on a number', option({ type: 10, max_length: 5 }), ['options.0.max_length']],
    ['a length over 6000', option({ max_length: 6001 }), ['options.0.max_length']],
    ['min length above max', option({ min_length: 5, max_length: 2 }), ['options.0.min_length']],
    ['channel types on text', option({ channel_types: [0] }), ['options.0.channel_types']],
    [
      'an unknown channel type',
      option({ type: 7, channel_types: [99] }),
      ['options.0.channel_types.0'],
    ],
    [
      'an option without a description',
      { name: 'dado', description: 'x', options: [{ type: 3, name: 'x', description: '' }] },
      ['options.0.description'],
    ],
    [
      'two options with one name',
      {
        name: 'dado',
        description: 'x',
        options: [
          { type: 3, name: 'x', description: 'x' },
          { type: 5, name: 'x', description: 'x' },
        ],
      },
      ['options.1.name'],
    ],
    [
      'a required one after an optional one',
      {
        name: 'dado',
        description: 'x',
        options: [
          { type: 3, name: 'a', description: 'x' },
          { type: 3, name: 'b', description: 'x', required: true },
        ],
      },
      ['options.1.required'],
    ],
    [
      'subcommands mixed with values',
      {
        name: 'dado',
        description: 'x',
        options: [
          { type: 1, name: 'a', description: 'x' },
          { type: 3, name: 'b', description: 'x' },
        ],
      },
      ['options'],
    ],
    [
      'a group inside a group',
      {
        name: 'dado',
        description: 'x',
        options: [
          {
            type: 2,
            name: 'a',
            description: 'x',
            options: [
              {
                type: 2,
                name: 'b',
                description: 'x',
                options: [{ type: 1, name: 'c', description: 'x' }],
              },
            ],
          },
        ],
      },
      ['options.0.options.0.type'],
    ],
    [
      'a subcommand inside a subcommand',
      {
        name: 'dado',
        description: 'x',
        options: [
          {
            type: 1,
            name: 'a',
            description: 'x',
            options: [{ type: 1, name: 'b', description: 'x' }],
          },
        ],
      },
      ['options.0.options.0.type'],
    ],
    [
      'an empty group',
      { name: 'dado', description: 'x', options: [{ type: 2, name: 'a', description: 'x' }] },
      ['options.0.options'],
    ],
    [
      'a required subcommand',
      {
        name: 'dado',
        description: 'x',
        options: [{ type: 1, name: 'a', description: 'x', required: true }],
      },
      ['options.0.required'],
    ],
    [
      'a bad bitfield',
      { name: 'dado', description: 'x', default_member_permissions: 'admin' },
      ['default_member_permissions'],
    ],
  ] as const)('%s', (_label, body, paths) => {
    expect(errorPaths(apiCommandInputSchema, body)).toEqual(paths);
  });

  it('more than 8000 characters, counting the longest translation of each text', () => {
    const long = 'x'.repeat(100);
    const options = Array.from({ length: 25 }, (_, i) => ({
      type: 3,
      name: `o${String(i)}`,
      description: long,
      description_localizations: { fr: long, de: long },
      choices: Array.from({ length: 25 }, (_, j) => ({
        name: `${long.slice(0, 90)}${String(j)}`,
        value: long,
      })),
    }));
    expect(errorPaths(apiCommandInputSchema, { name: 'big', description: 'x', options })).toEqual([
      '',
    ]);
  });
});

describe('the bulk PUT', () => {
  it('refuses two commands of a type with one name, and passes the caps', () => {
    expect(
      errorPaths(apiCommandListSchema, [
        { name: 'dado', description: 'x' },
        { name: 'dado', description: 'y' },
      ]),
    ).toEqual(['1.name']);
    // A slash command and a user command can share a name.
    expect(
      errorPaths(apiCommandListSchema, [
        { name: 'dado', description: 'x' },
        { type: 2, name: 'dado' },
      ]),
    ).toEqual([]);
    const users = Array.from({ length: 16 }, (_, i) => ({ type: 2, name: `User ${String(i)}` }));
    expect(errorPaths(apiCommandListSchema, users)).toEqual(['']);
  });

  it('keeps the id a library sends to update a command', () => {
    const result = parseApiInput(apiCommandListSchema, [
      { id: '1459486929715200001', name: 'dado', description: 'x' },
    ]);
    expect(result.ok && result.data[0]?.id).toBe('1459486929715200001');
  });
});

describe('default_member_permissions (Klang’s bits, docs/04)', () => {
  it('null is everyone, 0 only administrators', () => {
    expect(defaultMemberPermissionsFromApi(null)).toBeNull();
    expect(defaultMemberPermissionsFromApi(0n)).toBe(0n);
    expect(defaultMemberPermissionsToApi(null)).toBeNull();
    expect(defaultMemberPermissionsToApi(0n)).toBe('0');
  });

  it('translated bits go to ours and come back the same', () => {
    const discord = D.MANAGE_GUILD | D.BAN_MEMBERS | D.USE_APPLICATION_COMMANDS;
    const klang = defaultMemberPermissionsFromApi(discord);
    expect(klang).toBe(K.MANAGE_GUILD | K.BAN_MEMBERS | K.USE_APPLICATION_COMMANDS);
    expect(defaultMemberPermissionsToApi(klang)).toBe(discord.toString());
    // ADMINISTRATOR (Discord's 8) is ours 62.
    expect(defaultMemberPermissionsFromApi(D.ADMINISTRATOR)).toBe(K.ADMINISTRATOR);
  });

  it('a synthesized bit requires what it comes from; external emojis, nothing', () => {
    expect(defaultMemberPermissionsFromApi(D.EMBED_LINKS)).toBe(K.SEND_MESSAGES);
    expect(defaultMemberPermissionsFromApi(D.BYPASS_SLOWMODE)).toBe(K.MANAGE_MESSAGES);
    expect(defaultMemberPermissionsFromApi(D.USE_EXTERNAL_EMOJIS)).toBeNull();
  });

  it('a bit Klang has no pair for: only administrators', () => {
    expect(defaultMemberPermissionsFromApi(D.USE_SOUNDBOARD | D.SEND_MESSAGES)).toBe(0n);
  });

  it('comes in from the body', () => {
    expect(
      parsed({ name: 'ban', description: 'x', default_member_permissions: '4' })
        .defaultMemberPermissions,
    ).toBe(K.BAN_MEMBERS);
    expect(
      parsed({ name: 'ban', description: 'x', default_member_permissions: 0 })
        .defaultMemberPermissions,
    ).toBe(0n);
  });
});

describe('toApiCommand', () => {
  it('goes out in Discord’s shape, with compatible ids and Discord’s bits', () => {
    const command = toApiCommand(
      stored(parsed({ ...DISCORD_JS_DICE, default_member_permissions: String(D.MANAGE_GUILD) }), {
        guildId: '4000',
      }),
    );
    expectTypeOf(command).toEqualTypeOf<APIApplicationCommand>();
    expect(command).toEqual({
      id: compatId('1000'),
      type: 1,
      application_id: compatId('2000'),
      guild_id: compatId('4000'),
      name: 'dado',
      name_localizations: { 'en-US': 'dice', ko: '주사위' },
      description: 'Tira un dado',
      description_localizations: { 'en-US': 'Roll a die' },
      options: [
        {
          type: 4,
          name: 'caras',
          name_localizations: null,
          description: 'Cuántas caras',
          description_localizations: null,
          required: true,
          min_value: 2,
          max_value: 100,
        },
      ],
      default_member_permissions: String(D.MANAGE_GUILD),
      dm_permission: true,
      nsfw: false,
      integration_types: [0],
      contexts: [0, 1],
      version: compatId('3000'),
    });
  });

  it('a global command has no guild_id; a user command has no options', () => {
    const command = toApiCommand(stored(parsed({ type: 2, name: 'Report user' })));
    expect(command).not.toHaveProperty('guild_id');
    expect(command).not.toHaveProperty('options');
    expect(command.description).toBe('');
  });

  it('round trip: what a bot registers is what it reads back (options and choices)', () => {
    const body = {
      type: 1,
      name: 'pick',
      description: 'Pick',
      options: [
        {
          type: 3,
          name: 'fruit',
          description: 'Fruit',
          required: true,
          choices: [{ name: 'Apple', name_localizations: { fr: 'Pomme' }, value: 'apple' }],
        },
        { type: 7, name: 'where', description: 'Where', channel_types: [0, 11] },
        {
          type: 3,
          name: 'search',
          description: 'Search',
          autocomplete: true,
          min_length: 2,
          max_length: 50,
        },
        { type: 10, name: 'weight', description: 'Weight', min_value: -1.5, max_value: 9.75 },
      ],
    };
    const out = toApiCommand(stored(parsed(body)));
    expect(out.options).toEqual([
      {
        type: 3,
        name: 'fruit',
        name_localizations: null,
        description: 'Fruit',
        description_localizations: null,
        required: true,
        choices: [{ name: 'Apple', name_localizations: { fr: 'Pomme' }, value: 'apple' }],
      },
      {
        type: 7,
        name: 'where',
        name_localizations: null,
        description: 'Where',
        description_localizations: null,
        channel_types: [0, 11],
      },
      {
        type: 3,
        name: 'search',
        name_localizations: null,
        description: 'Search',
        description_localizations: null,
        min_length: 2,
        max_length: 50,
        autocomplete: true,
      },
      {
        type: 10,
        name: 'weight',
        name_localizations: null,
        description: 'Weight',
        description_localizations: null,
        min_value: -1.5,
        max_value: 9.75,
      },
    ]);
    // And it validates again as it is: a PATCH merges over it.
    expect(parsed(out).options).toEqual(parsed(body).options);
  });
});

describe('the list GETs (with_localizations)', () => {
  const dice = () =>
    stored(
      parsed({
        ...DISCORD_JS_DICE,
        options: [
          {
            type: 3,
            name: 'color',
            name_localizations: { 'en-US': 'colour' },
            description: 'Color',
            description_localizations: { 'en-US': 'Colour' },
            choices: [{ name: 'Rojo', name_localizations: { 'en-US': 'Red' }, value: 'red' }],
          },
        ],
      }),
    );

  it('the query: true, false, 1 and 0 (any case); anything else is a 50035', () => {
    const parse = (value?: string) =>
      parseApiInput(
        listCommandsQuerySchema,
        value === undefined ? {} : { with_localizations: value },
      );
    expect(parse()).toEqual({ ok: true, data: { with_localizations: false } });
    for (const yes of ['true', 'True', '1']) {
      expect(parse(yes)).toEqual({ ok: true, data: { with_localizations: true } });
    }
    for (const no of ['false', 'FALSE', '0']) {
      expect(parse(no)).toEqual({ ok: true, data: { with_localizations: false } });
    }
    const wrong = parse('yes');
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error.body.code).toBe(50035);
  });

  it('with_localizations: the same as toApiCommand', () => {
    expect(toListedApiCommand(dice(), { withLocalizations: true, locale: null })).toEqual(
      toApiCommand(dice()),
    );
  });

  it('without it: no maps anywhere (command, options, choices), and no *_localized without a locale', () => {
    const listed = toListedApiCommand(dice(), { withLocalizations: false, locale: null });
    const text = JSON.stringify(listed);
    expect(text).not.toContain('_localizations');
    expect(text).not.toContain('_localized');
    expect(listed.name).toBe('dado');
    expect(listed.options?.[0]).toMatchObject({ name: 'color', choices: [{ name: 'Rojo' }] });
  });

  it('with X-Discord-Locale: the locale’s text, or the base one without a translation', () => {
    const listed = toListedApiCommand(dice(), { withLocalizations: false, locale: 'en-US' });
    expect(listed).toMatchObject({
      name: 'dado',
      name_localized: 'dice',
      description_localized: 'Roll a die',
      options: [
        {
          name_localized: 'colour',
          description_localized: 'Colour',
          choices: [{ name: 'Rojo', name_localized: 'Red', value: 'red' }],
        },
      ],
    });
    const french = toListedApiCommand(dice(), { withLocalizations: false, locale: 'fr' });
    expect(french).toMatchObject({ name_localized: 'dado', description_localized: 'Tira un dado' });
  });

  it('the header: a Discord locale, or nothing', () => {
    expect(discordLocaleFromHeader('es-ES')).toBe('es-ES');
    expect(discordLocaleFromHeader(' ko ')).toBe('ko');
    expect(discordLocaleFromHeader('es')).toBeNull();
    expect(discordLocaleFromHeader(undefined)).toBeNull();
    expect(discordLocaleFromHeader(['fr'])).toBeNull();
  });
});

describe('sameCommand (an unchanged command isn’t written again)', () => {
  it('what discord.js and discord.py send again for the stored command is the same', () => {
    for (const body of [DISCORD_JS_DICE, DISCORD_PY_DICE]) {
      // Read back from the database: through JSON, as jsonb gives it.
      const saved = JSON.parse(JSON.stringify(stored(parsed(body)))) as StoredCommand;
      expect(sameCommand(saved, parsed(body))).toBe(true);
    }
  });

  it('keys in another order, contexts in another order: still the same', () => {
    const saved = stored(parsed(DISCORD_JS_DICE));
    const shuffled = {
      ...saved,
      contexts: [1, 0],
      options: saved.options.map((option) =>
        Object.fromEntries(Object.entries(option).reverse()),
      ) as unknown as StoredCommand['options'],
    };
    expect(sameCommand(shuffled, parsed(DISCORD_JS_DICE))).toBe(true);
  });

  it('any change counts: a description, a translation, an option, the permissions, nsfw', () => {
    const saved = stored(parsed(DISCORD_JS_DICE));
    const changes = [
      { description: 'Otro' },
      { name_localizations: { 'en-US': 'die' } },
      { options: [] },
      { default_member_permissions: String(D.MANAGE_GUILD) },
      { nsfw: true },
      { contexts: [0] },
    ];
    for (const change of changes) {
      expect(
        sameCommand(saved, parsed({ ...DISCORD_JS_DICE, ...change })),
        JSON.stringify(change),
      ).toBe(false);
    }
  });
});

describe('toApiCommandPermissions', () => {
  const context = { guildId: '500', everyoneRoleId: '501' };

  it('one object per command (or per application), with Discord’s constants', () => {
    const out = toApiCommandPermissions(context, '900', [
      { commandId: '700', targetId: '501', targetType: 'role', allowed: false },
      { commandId: '700', targetId: '502', targetType: 'role', allowed: true },
      { commandId: '700', targetId: '500', targetType: 'channel', allowed: false },
      { commandId: '900', targetId: '503', targetType: 'channel', allowed: true },
      { commandId: '900', targetId: '504', targetType: 'user', allowed: true },
    ]);
    expect(out).toEqual([
      {
        id: compatId('700'),
        application_id: compatId('900'),
        guild_id: compatId('500'),
        permissions: [
          // @everyone is the server's id; "every channel", the server's id minus one.
          { id: compatId('500'), type: 1, permission: false },
          { id: compatId('502'), type: 1, permission: true },
          { id: (BigInt(compatId('500')) - 1n).toString(), type: 3, permission: false },
        ],
      },
      {
        id: compatId('900'),
        application_id: compatId('900'),
        guild_id: compatId('500'),
        permissions: [
          { id: compatId('503'), type: 3, permission: true },
          { id: compatId('504'), type: 2, permission: true },
        ],
      },
    ]);
  });

  it('nothing set: an empty list', () => {
    expect(toApiCommandPermissions(context, '900', [])).toEqual([]);
  });
});

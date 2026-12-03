import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DiscordPermission,
  DISCORD_PERMISSION_MAP,
  channelLayer,
  discordTemplateCode,
  convertDiscordTemplate,
  fromDiscordPermissions,
  unsupportedDiscordPermissions,
  stripDiscordMentions,
  discordTemplateSchema,
  importPreview,
  importPreviewSchema,
  type SkippedChannel,
  type ImportedChannel,
  type SkippedImportItems,
  type ImportLimits,
  type ImportedOverwrite,
  type ImportPlan,
  type DiscordTemplate,
} from './discord.js';
import {
  ALL_PERMISSIONS,
  Permission,
  computePermissions,
  type Overwrite,
  type PermissionName,
} from './permissions.js';

/**
 * The stored templates, the same ones the simulated Discord serves: invented, with the shape of
 * Discord's responses (a small book club, a bot's support server and a decorated gaming server).
 */
function fixture(name: string): DiscordTemplate {
  const path = fileURLToPath(new URL(`../fixtures/discord/${name}.json`, import.meta.url));
  return discordTemplateSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

const NO_CAPS: ImportLimits = { maxChannels: 500, maxRoles: 100 };

/** A seeded generator: the random cases are the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the permission table', () => {
  /**
   * Bit by bit, written by hand and apart from the code's table: if someone changes a row
   * there, this fails. It's the same as docs/04, Discord permissions.
   */
  const EXPECTED: Record<number, readonly PermissionName[]> = {
    0: ['CREATE_INVITE'],
    1: ['KICK_MEMBERS'],
    2: ['BAN_MEMBERS'],
    3: ['ADMINISTRATOR'],
    4: ['MANAGE_CHANNELS'],
    5: ['MANAGE_GUILD'],
    6: ['ADD_REACTIONS'],
    7: ['VIEW_AUDIT_LOG'],
    8: ['PRIORITY_SPEAKER'],
    9: ['VIDEO', 'SCREEN_SHARE'],
    10: ['VIEW_CHANNEL'],
    11: ['SEND_MESSAGES'],
    12: [],
    13: ['MANAGE_MESSAGES'],
    14: [],
    15: ['ATTACH_FILES'],
    16: [],
    17: ['MENTION_EVERYONE'],
    18: [],
    19: ['VIEW_GUILD_INSIGHTS'],
    20: ['CONNECT'],
    21: ['SPEAK'],
    22: ['MUTE_MEMBERS'],
    23: ['DEAFEN_MEMBERS'],
    24: ['MOVE_MEMBERS'],
    25: [],
    26: ['CHANGE_NICKNAME'],
    27: ['MANAGE_NICKNAMES'],
    28: ['MANAGE_ROLES'],
    29: ['MANAGE_WEBHOOKS'],
    30: ['MANAGE_GUILD_EXPRESSIONS'],
    31: ['USE_APPLICATION_COMMANDS'],
    32: [],
    33: [],
    34: ['MANAGE_THREADS'],
    35: ['CREATE_THREADS'],
    36: [],
    37: [],
    38: ['SEND_MESSAGES_IN_THREADS'],
    39: [],
    40: ['MODERATE_MEMBERS'],
    41: [],
    42: [],
    43: [],
    44: [],
    45: [],
    46: [],
    48: [],
    49: [],
    50: [],
    51: ['PIN_MESSAGES'],
    52: [],
  };

  it('each Discord bit goes to its own, or to none', () => {
    for (let bit = 0; bit < 64; bit++) {
      const expected = (EXPECTED[bit] ?? []).reduce((sum, name) => sum | Permission[name], 0n);
      expect(fromDiscordPermissions(1n << BigInt(bit)), `bit ${String(bit)}`).toBe(expected);
    }
  });

  it('the table has every Discord permission and none extra', () => {
    expect(Object.keys(DISCORD_PERMISSION_MAP).sort()).toEqual(
      Object.keys(DiscordPermission).sort(),
    );
    for (const [name, bit] of Object.entries(DiscordPermission)) {
      const bitIndex = bit.toString(2).length - 1;
      expect(EXPECTED[bitIndex], name).toBeDefined();
    }
  });

  it('each Klang permission comes from a single Discord bit, and all come from one', () => {
    const sources = new Map<bigint, number>();
    for (let bit = 0; bit < 64; bit++) {
      const klang = fromDiscordPermissions(1n << BigInt(bit));
      for (const value of Object.values(Permission)) {
        if ((klang & value) !== 0n) sources.set(value, (sources.get(value) ?? 0) + 1);
      }
    }
    for (const [name, value] of Object.entries(Permission)) {
      expect(sources.get(value), name).toBe(1);
    }
  });

  it('translating respects unions (bit by bit), with thousands of random bitfields', () => {
    const r = seeded(1);
    for (let round = 0; round < 2000; round++) {
      const a = BigInt(Math.floor(r() * 2 ** 31)) | (BigInt(Math.floor(r() * 2 ** 22)) << 31n);
      const b = BigInt(Math.floor(r() * 2 ** 31)) | (BigInt(Math.floor(r() * 2 ** 22)) << 31n);
      expect(fromDiscordPermissions(a | b)).toBe(
        fromDiscordPermissions(a) | fromDiscordPermissions(b),
      );
    }
    expect(fromDiscordPermissions((1n << 64n) - 1n)).toBe(ALL_PERMISSIONS);
  });

  it('the Discord default @everyone brings what is expected', () => {
    // The default one Discord gives a new server, the one in the book club template.
    const klang = fromDiscordPermissions(2248329584434769n, { pinFollowsManageMessages: true });
    expect(klang & Permission.VIEW_CHANNEL).toBe(Permission.VIEW_CHANNEL);
    expect(klang & Permission.SEND_MESSAGES).toBe(Permission.SEND_MESSAGES);
    expect(klang & Permission.CONNECT).toBe(Permission.CONNECT);
    expect(klang & Permission.ADMINISTRATOR).toBe(0n);
    expect(klang & Permission.MANAGE_GUILD).toBe(0n);
  });

  it('in a template from before pinning was split, whoever manages messages pins', () => {
    const manage = DiscordPermission.MANAGE_MESSAGES;
    expect(fromDiscordPermissions(manage)).toBe(Permission.MANAGE_MESSAGES);
    expect(fromDiscordPermissions(manage, { pinFollowsManageMessages: true })).toBe(
      Permission.MANAGE_MESSAGES | Permission.PIN_MESSAGES,
    );
    expect(fromDiscordPermissions(0n, { pinFollowsManageMessages: true })).toBe(0n);
  });

  it('says which Discord permissions cannot be brought over', () => {
    expect(
      unsupportedDiscordPermissions(
        DiscordPermission.READ_MESSAGE_HISTORY |
          DiscordPermission.VIEW_CHANNEL |
          DiscordPermission.MODERATE_MEMBERS |
          DiscordPermission.BYPASS_SLOWMODE,
      ),
    ).toEqual(['READ_MESSAGE_HISTORY', 'BYPASS_SLOWMODE']);
    expect(unsupportedDiscordPermissions(DiscordPermission.STREAM)).toEqual([]);
  });

  it('timeout (MODERATE_MEMBERS, Discord bit 40) goes to our bit 30', () => {
    expect(DiscordPermission.MODERATE_MEMBERS).toBe(1n << 40n);
    expect(Permission.MODERATE_MEMBERS).toBe(1n << 30n);
    expect(fromDiscordPermissions(1n << 40n)).toBe(Permission.MODERATE_MEMBERS);
    // Discord's 30 is the emoji one, not the timeout one.
    expect(fromDiscordPermissions(1n << 30n)).toBe(Permission.MANAGE_GUILD_EXPRESSIONS);
  });

  it('managing webhooks (MANAGE_WEBHOOKS, Discord bit 29) goes to our bit 31', () => {
    expect(DiscordPermission.MANAGE_WEBHOOKS).toBe(1n << 29n);
    expect(Permission.MANAGE_WEBHOOKS).toBe(1n << 31n);
    expect(fromDiscordPermissions(1n << 29n)).toBe(Permission.MANAGE_WEBHOOKS);
    // Our 29 is the emoji one: Discord's 29 never lands there.
    expect(fromDiscordPermissions(1n << 29n) & Permission.MANAGE_GUILD_EXPRESSIONS).toBe(0n);
    expect(unsupportedDiscordPermissions(DiscordPermission.MANAGE_WEBHOOKS)).toEqual([]);
  });

  it('using commands (USE_APPLICATION_COMMANDS, Discord bit 31) goes to our bit 17 (0.0.26)', () => {
    expect(DiscordPermission.USE_APPLICATION_COMMANDS).toBe(1n << 31n);
    expect(Permission.USE_APPLICATION_COMMANDS).toBe(1n << 17n);
    expect(fromDiscordPermissions(1n << 31n)).toBe(Permission.USE_APPLICATION_COMMANDS);
    // Discord's 17 is MENTION_EVERYONE, never ours 17; our 31 is MANAGE_WEBHOOKS.
    expect(fromDiscordPermissions(1n << 17n)).toBe(Permission.MENTION_EVERYONE);
    expect(fromDiscordPermissions(1n << 31n) & Permission.MANAGE_WEBHOOKS).toBe(0n);
    expect(unsupportedDiscordPermissions(DiscordPermission.USE_APPLICATION_COMMANDS)).toEqual([]);
  });

  it('in a template from before commands, whoever writes uses them', () => {
    const send = DiscordPermission.SEND_MESSAGES;
    expect(fromDiscordPermissions(send)).toBe(Permission.SEND_MESSAGES);
    expect(fromDiscordPermissions(send, { commandsFollowSendMessages: true })).toBe(
      Permission.SEND_MESSAGES | Permission.USE_APPLICATION_COMMANDS,
    );
    expect(fromDiscordPermissions(0n, { commandsFollowSendMessages: true })).toBe(0n);
    // The book club template's @everyone (Discord's default) doesn't carry bit 31.
    const everyone = 2248329584434769n;
    expect(everyone & DiscordPermission.USE_APPLICATION_COMMANDS).toBe(0n);
    expect(
      fromDiscordPermissions(everyone, { commandsFollowSendMessages: true }) &
        Permission.USE_APPLICATION_COMMANDS,
    ).toBe(Permission.USE_APPLICATION_COMMANDS);
  });
});

describe('the link', () => {
  it.each([
    ['https://discord.new/FakeBookClub', 'FakeBookClub'],
    ['discord.new/FakeBookClub', 'FakeBookClub'],
    ['  https://discord.new/FakeBookClub/  ', 'FakeBookClub'],
    ['https://discord.com/template/FakeBookClub', 'FakeBookClub'],
    ['https://www.discord.com/template/FakeBookClub', 'FakeBookClub'],
    ['discord.com/template/FakeBookClub?ref=x', 'FakeBookClub'],
    ['https://discordapp.com/template/FakeBookClub', 'FakeBookClub'],
    ['https://canary.discord.com/templates/FakeBookClub', 'FakeBookClub'],
    ['FakeBookClub', 'FakeBookClub'],
  ])('%s', (text, code) => {
    expect(discordTemplateCode(text)).toBe(code);
  });

  it.each([
    '',
    'https://evil.example/template/FakeBookClub',
    'https://discord.com.evil.example/template/FakeBookClub',
    'https://discord.com/invite/FakeBookClub',
    'https://discord.gg/FakeBookClub',
    'https://discord.com/template/FakeBookClub/extra',
    'https://discord.new/../guilds/1',
    'https://discord.new/abc%2F..%2Fx',
    'https://discord.com/template/Fake-Book',
    'https://user:pw@discord.new/',
    'javascript:alert(1)',
    'http://169.254.169.254/latest/meta-data',
    'a'.repeat(33),
    'abc',
  ])('rejects %s', (text) => {
    expect(discordTemplateCode(text)).toBeNull();
  });
});

describe('what Discord sends', () => {
  it('accepts the stored templates', () => {
    for (const name of ['book-club', 'bot-support', 'gaming-community']) {
      expect(() => fixture(name)).not.toThrow();
    }
  });

  const base = (): Record<string, unknown> => ({
    code: 'abcd1234',
    name: 'P',
    serialized_source_guild: {
      name: 'S',
      roles: [{ id: 0, name: '@everyone', permissions: '1024' }],
      channels: [],
    },
  });

  it('rejects shapes that are not a template', () => {
    const cases: unknown[] = [
      null,
      'texto',
      { message: 'Unknown server template', code: 10057 },
      { ...base(), serialized_source_guild: { name: 'S', roles: [], channels: [] } },
      {
        ...base(),
        serialized_source_guild: {
          name: 'S',
          roles: [{ id: 0, name: '@everyone', permissions: '12a' }],
          channels: [],
        },
      },
      {
        ...base(),
        serialized_source_guild: {
          name: 'S',
          roles: [{ id: -1, name: '@everyone', permissions: '0' }],
          channels: [],
        },
      },
      {
        ...base(),
        serialized_source_guild: {
          name: 'S',
          roles: [{ id: 0, name: '@everyone', permissions: '0' }],
          channels: [{ id: 1, type: 0, name: 'x'.repeat(201) }],
        },
      },
      {
        ...base(),
        serialized_source_guild: {
          name: 'S',
          roles: [{ id: 0, name: '@everyone', permissions: '0' }],
          channels: Array.from({ length: 1501 }, (_, i) => ({ id: i, type: 0, name: 'c' })),
        },
      },
    ];
    for (const testCase of cases)
      expect(discordTemplateSchema.safeParse(testCase).success).toBe(false);
    expect(discordTemplateSchema.safeParse(base()).success).toBe(true);
  });

  it('huge bitfields stay within 64 bits', () => {
    const template = discordTemplateSchema.parse({
      ...base(),
      serialized_source_guild: {
        name: 'S',
        roles: [{ id: 0, name: '@everyone', permissions: '99999999999999999999' }],
        channels: [],
      },
    });
    expect(template.serialized_source_guild.roles[0]?.permissions).toBeLessThan(1n << 64n);
  });
});

// --- Inheritance: Discord (one layer) versus Klang (category and channel) ---

/** The permissions in Discord, with its single-layer algorithm and its bits. */
function inDiscord(
  everyone: bigint,
  memberRoles: readonly bigint[],
  channel: ReadonlyMap<string, Overwrite>,
  everyoneId: string,
  memberIds: readonly string[],
): bigint {
  let perms = everyone;
  for (const role of memberRoles) perms |= role;
  if ((perms & DiscordPermission.ADMINISTRATOR) !== 0n) return (1n << 64n) - 1n;
  const e = channel.get(everyoneId);
  if (e) perms = (perms & ~e.deny) | e.allow;
  let deny = 0n;
  let allow = 0n;
  for (const id of memberIds) {
    const ow = channel.get(id);
    if (ow) {
      deny |= ow.deny;
      allow |= ow.allow;
    }
  }
  perms = (perms & ~deny) | allow;
  return (perms & DiscordPermission.VIEW_CHANNEL) === 0n ? 0n : perms;
}

describe('the channel layer', () => {
  /** Klang bits to play with: few, so they often coincide. */
  const BITS = [
    Permission.VIEW_CHANNEL,
    Permission.SEND_MESSAGES,
    Permission.ATTACH_FILES,
    Permission.CONNECT,
  ];
  const ROLES = ['1', '2', '3', '4'];

  function randomBits(r: () => number): bigint {
    return BITS.reduce((sum, bit) => (r() < 0.35 ? sum | bit : sum), 0n);
  }
  function randomLayer(r: () => number, targets: readonly string[]): Map<string, Overwrite> {
    const layer = new Map<string, Overwrite>();
    for (const target of targets) {
      if (r() < 0.45) continue;
      const allow = randomBits(r);
      const deny = randomBits(r) & ~allow;
      if (allow !== 0n || deny !== 0n) layer.set(target, { allow, deny });
    }
    return layer;
  }

  // Thousands of cases: on the CI machines it went over the default 5 s.
  it('gives the same as Discord, or never more, in thousands of random cases', () => {
    const r = seeded(7);
    let exactCount = 0;
    let approximateCount = 0;
    for (let round = 0; round < 4000; round++) {
      const everyone = randomBits(r);
      const rolePermissions = new Map<string, bigint>([['0', everyone]]);
      for (const role of ROLES) {
        rolePermissions.set(role, r() < 0.05 ? Permission.ADMINISTRATOR : randomBits(r));
      }
      const category = randomLayer(r, ['0', ...ROLES]);
      // Sometimes synced: the same as its category.
      const channel = r() < 0.15 ? new Map(category) : randomLayer(r, ['0', ...ROLES]);

      const layer = channelLayer(category, channel, '0', rolePermissions);
      const overwrites = layer.overwrites;
      if (layer.exact) exactCount++;
      else approximateCount++;

      // Every combination of roles someone can have.
      for (let mask = 0; mask < 1 << ROLES.length; mask++) {
        const ids = ROLES.filter((_, i) => (mask & (1 << i)) !== 0);
        const roles = ids.map((id) => ({
          id,
          permissions: rolePermissions.get(id) ?? 0n,
          position: Number(id),
        }));
        const guild = {
          type: 'server' as const,
          ownerId: null,
          everyoneRole: { id: '0', permissions: everyone, position: 0 },
        };
        // Discord: one layer, the channel's (the algorithm is ours with one layer).
        const discord = computePermissions({
          member: { userId: 'u', roles },
          guild,
          channel: { overwrites: channel },
        });
        const klang = computePermissions({
          member: { userId: 'u', roles },
          guild,
          channel: { overwrites, parentOverwrites: category },
        });
        if (layer.exact) expect(klang).toBe(discord);
        else expect(klang & ~discord).toBe(0n);
      }
    }
    // So the test goes through both paths.
    expect(exactCount).toBeGreaterThan(1000);
    expect(approximateCount).toBeGreaterThan(10);
  }, 30_000);

  it('a synced channel carries no overwrites: it inherits', () => {
    const category = new Map([['0', { allow: 0n, deny: Permission.VIEW_CHANNEL }]]);
    const layer = channelLayer(
      category,
      new Map(category),
      '0',
      new Map([['0', Permission.VIEW_CHANNEL]]),
    );
    expect(layer.overwrites.size).toBe(0);
    expect(layer.exact).toBe(true);
  });

  it('an open channel in a closed category stays open', () => {
    // The category closes it to @everyone; the channel, unsynced, has nothing.
    const category = new Map([['0', { allow: 0n, deny: Permission.VIEW_CHANNEL }]]);
    const { overwrites } = channelLayer(
      category,
      new Map(),
      '0',
      new Map([['0', Permission.VIEW_CHANNEL]]),
    );
    expect(overwrites.get('0')).toEqual({ allow: Permission.VIEW_CHANNEL, deny: 0n });
  });
});

// --- The stored templates, end to end ---

/** The plan keys to Klang permissions, for `computePermissions`. */
function context(plan: ImportPlan) {
  const roleByKey = new Map(plan.roles.map((role) => [role.key, role]));
  const layerOf = (key: string) =>
    new Map(
      (plan.channels.find((channel) => channel.key === key)?.overwrites ?? []).map((ow) => [
        ow.target,
        { allow: ow.allow, deny: ow.deny },
      ]),
    );
  return { roleByKey, layerOf };
}

describe('converting a Discord template', () => {
  it('the book club, a small server with the default @everyone, comes out as in Discord', () => {
    const plan = convertDiscordTemplate(fixture('book-club'), NO_CAPS);
    expect(plan.name).toBe('Corner Book Club');
    expect(plan.roles).toEqual([]);
    expect(
      plan.channels.map((c) => [c.type, c.name, c.parentKey, c.position, c.overwrites.length]),
    ).toEqual([
      ['category', 'Talk', null, 0, 0],
      ['text', 'general', '1', 0, 0],
      ['text', 'now-reading', '1', 1, 0],
      ['text', 'recommendations', '1', 2, 0],
      ['category', 'Voice', null, 1, 0],
      ['voice', 'Reading Room', '5', 0, 0],
      ['voice', 'Book Swap', '5', 1, 0],
    ]);
    expect(plan.welcomeChannelKey).toBe('2');
    expect(plan.notifications).toBe('all');
    expect(plan.skipped).toEqual({
      channels: [],
      roles: [],
      memberOverwrites: 0,
    } satisfies SkippedImportItems);
    expect(plan.everyone.permissions & Permission.SEND_MESSAGES).toBe(Permission.SEND_MESSAGES);
  });

  it('the Discord verification level comes translated (docs/02, raid protection)', () => {
    // The three stored ones bring 0, 1 and 3: none, verified email and member for over 10 min.
    expect(convertDiscordTemplate(fixture('book-club'), NO_CAPS).verificationLevel).toBe('none');
    expect(convertDiscordTemplate(fixture('gaming-community'), NO_CAPS).verificationLevel).toBe(
      'email',
    );
    expect(convertDiscordTemplate(fixture('bot-support'), NO_CAPS).verificationLevel).toBe(
      'member_age',
    );
  });

  it('the support server of a bot: forum, adults only, slow mode, roles and private channels', () => {
    const plan = convertDiscordTemplate(fixture('bot-support'), NO_CAPS);
    expect(plan.roles).toHaveLength(29);
    // Bottom to top, as in Discord: the last one is the highest.
    expect(plan.roles.at(-1)?.name).toBe('Founder');
    expect(plan.roles.map((r) => r.position)).toEqual(plan.roles.map((_, i) => i + 1));

    const forum = plan.channels.find((c) => c.name === 'feedback');
    expect(forum).toMatchObject({
      type: 'text',
      convertedFrom: 'forum',
      parentKey: '18',
    } satisfies Partial<ImportedChannel>);
    expect(plan.channels.find((c) => c.name === 'spam-logs')?.nsfw).toBe(true);
    expect(plan.channels.find((c) => c.name === 'suggestions')?.slowmode).toBe(21600);
    expect(plan.channels.find((c) => c.key === '1')?.name).toBe('📌 Rules and Info');
    // The welcome one is the template's.
    expect(plan.welcomeChannelKey).toBe('29');
    // @everyone doesn't see the staff one.
    expect(plan.channels.find((c) => c.key === '10')?.isPrivate).toBe(true);
    expect(plan.channels.find((c) => c.key === '29')?.isPrivate).toBe(false);
    // It's from after Discord split pinning: it carries it and it's respected.
    expect(plan.unsupportedPermissions).toContain('READ_MESSAGE_HISTORY');
  });

  it('in a template from before pinning was split, those who managed messages pin', () => {
    const plan = convertDiscordTemplate(fixture('gaming-community'), NO_CAPS);
    const managers = plan.roles.filter((r) => (r.permissions & Permission.MANAGE_MESSAGES) !== 0n);
    expect(managers.length).toBeGreaterThan(0);
    for (const role of managers) {
      expect(role.permissions & Permission.PIN_MESSAGES, role.name).toBe(Permission.PIN_MESSAGES);
    }
  });

  it.each(['book-club', 'bot-support', 'gaming-community'])(
    '%s: the permissions of each channel, for each role, are Discord ones',
    (name) => {
      const template = fixture(name);
      const plan = convertDiscordTemplate(template, NO_CAPS);
      const source = template.serialized_source_guild;
      const pinFollows =
        !source.roles.some((r) => (r.permissions & DiscordPermission.PIN_MESSAGES) !== 0n) &&
        !source.channels.some((c) =>
          (c.permission_overwrites ?? []).some(
            (ow) => ((ow.allow | ow.deny) & DiscordPermission.PIN_MESSAGES) !== 0n,
          ),
        );
      const commandsFollow =
        !source.roles.some(
          (r) => (r.permissions & DiscordPermission.USE_APPLICATION_COMMANDS) !== 0n,
        ) &&
        !source.channels.some((c) =>
          (c.permission_overwrites ?? []).some(
            (ow) => ((ow.allow | ow.deny) & DiscordPermission.USE_APPLICATION_COMMANDS) !== 0n,
          ),
        );
      const discordEveryone = source.roles[0];
      if (!discordEveryone) throw new Error('sin @everyone');
      const { roleByKey, layerOf } = context(plan);
      const guild = {
        type: 'server' as const,
        ownerId: null,
        everyoneRole: {
          id: plan.everyone.key,
          permissions: plan.everyone.permissions,
          position: 0,
        },
      };

      // Each role alone, and nobody: what is seen and can be done in each channel.
      const whoSets = [[], ...plan.roles.map((role) => [role.key])];
      let compared = 0;
      for (const channel of plan.channels) {
        const discordChannel = source.channels.find((c) => String(c.id) === channel.key);
        if (!discordChannel) throw new Error('falta el canal');
        const discordLayer = new Map(
          (discordChannel.permission_overwrites ?? []).map((ow) => [
            String(ow.id),
            { allow: ow.allow, deny: ow.deny },
          ]),
        );
        for (const ids of whoSets) {
          const discordRoles = ids.map(
            (id) => source.roles.find((r) => String(r.id) === id)?.permissions ?? 0n,
          );
          const discord = inDiscord(
            discordEveryone.permissions,
            discordRoles,
            discordLayer,
            '0',
            ids,
          );
          const klang = computePermissions({
            member: {
              userId: 'u',
              roles: ids.map((id) => ({
                id,
                permissions: roleByKey.get(id)?.permissions ?? 0n,
                position: roleByKey.get(id)?.position ?? 0,
              })),
            },
            guild,
            channel: {
              overwrites: layerOf(channel.key),
              parentOverwrites: channel.parentKey === null ? undefined : layerOf(channel.parentKey),
            },
          });
          const expected = fromDiscordPermissions(discord, {
            pinFollowsManageMessages: pinFollows,
            commandsFollowSendMessages: commandsFollow,
          });
          if (channel.approximate) expect(klang & ~expected).toBe(0n);
          else expect(klang, `${channel.name} con ${ids.join(',') || 'nadie'}`).toBe(expected);
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(0);
    },
  );

  it('cuts to the plan caps: the last channels and the bottom roles', () => {
    const plan = convertDiscordTemplate(fixture('bot-support'), {
      maxChannels: 5,
      maxRoles: 4,
    });
    expect(plan.channels).toHaveLength(5);
    expect(plan.channels.map((c) => c.name)).toEqual([
      '📌 Rules and Info',
      'rules-and-info',
      'faq',
      'starboard',
      '🔨 Staff',
    ]);
    expect(plan.skipped.channels.filter((c) => c.reason === 'limit')).toHaveLength(30);
    // The top three, bottom to top.
    expect(plan.roles.map((r) => r.name)).toEqual(['Admin', 'Developer', 'Founder']);
    expect(plan.skipped.roles[0]).toBe(
      'congrats on reading role names, the faq is the next thing to read',
    );
    expect(plan.skipped.roles).toHaveLength(26);
    // The overwrites of a role that isn't created aren't brought over.
    const keys = new Set([plan.everyone.key, ...plan.roles.map((r) => r.key)]);
    for (const channel of plan.channels) {
      for (const ow of channel.overwrites) expect(keys.has(ow.target)).toBe(true);
    }
  });

  it('without room for channels, none; and the server is left without a welcome channel', () => {
    const plan = convertDiscordTemplate(fixture('book-club'), {
      maxChannels: 0,
      maxRoles: 1,
    });
    expect(plan.channels).toEqual([]);
    expect(plan.welcomeChannelKey).toBeNull();
  });

  it('converts or leaves out each channel type, and trusts neither names nor numbers', () => {
    const plan = convertDiscordTemplate(
      discordTemplateSchema.parse({
        code: 'abcd1234',
        name: 'Plantilla',
        serialized_source_guild: {
          // One letter isn't a server name: the template's is used.
          name: ' x ',
          default_message_notifications: 1,
          roles: [{ id: 0, name: '@everyone', permissions: '1024' }],
          channels: [
            { id: 1, type: 5, name: 'Anuncios Importantes', position: 0 },
            { id: 2, type: 13, name: 'Escenario', position: 0, user_limit: 500 },
            { id: 3, type: 15, name: 'foro', position: 1, topic: 'a'.repeat(4000) },
            { id: 4, type: 14, name: 'directorio', position: 2 },
            { id: 5, type: 11, name: 'hilo', position: 3 },
            { id: 6, type: 0, name: '\u0000\u0007', position: 4, rate_limit_per_user: 99999 },
            { id: 7, type: 2, name: 'voz', position: 1, parent_id: 99, user_limit: 12 },
          ],
        },
      }),
      NO_CAPS,
    );
    expect(plan.name).toBe('Plantilla');
    expect(plan.notifications).toBe('mentions');
    expect(plan.channels.map((c) => [c.type, c.name, c.convertedFrom, c.userLimit])).toEqual([
      ['text', 'anuncios-importantes', 'announcement', null],
      ['text', 'foro', 'forum', null],
      ['text', 'general', null, null],
      ['voice', 'Escenario', 'stage', 99],
      // A parent that doesn't exist: to the top level.
      ['voice', 'voz', null, 12],
    ]);
    expect(plan.channels.find((c) => c.name === 'foro')?.topic).toHaveLength(1024);
    expect(plan.channels.find((c) => c.key === '6')?.slowmode).toBe(21600);
    expect(plan.skipped.channels).toEqual([
      { name: 'directorio', discordType: 14, reason: 'type' },
      { name: 'hilo', discordType: 11, reason: 'type' },
    ] satisfies SkippedChannel[]);
  });

  it('Discord mentions in a topic leave no loose numbers', () => {
    expect(stripDiscordMentions('Usa <#820588788580483079> y avisa a <@&12> o <@!34>.')).toBe(
      'Usa #? y avisa a @? o @?.',
    );
    const plan = convertDiscordTemplate(fixture('bot-support'), NO_CAPS);
    expect(plan.channels.find((c) => c.key === '29')?.topic).toBe(
      'Hang out here. For help, use #?.',
    );
  });

  it('member overwrites are not brought over, and are counted', () => {
    const plan = convertDiscordTemplate(
      discordTemplateSchema.parse({
        code: 'abcd1234',
        name: 'P',
        serialized_source_guild: {
          name: 'Servidor',
          roles: [{ id: 0, name: '@everyone', permissions: '1024' }],
          channels: [
            {
              id: 1,
              type: 0,
              name: 'a',
              permission_overwrites: [
                { id: 5, type: 1, allow: '1024', deny: '0' },
                { id: 0, type: 0, allow: '0', deny: '1024' },
                { id: 77, type: 0, allow: '1024', deny: '0' },
              ],
            },
          ],
        },
      }),
      NO_CAPS,
    );
    expect(plan.skipped.memberOverwrites).toBe(1);
    expect(plan.channels[0]?.overwrites).toEqual([
      { target: '0', allow: 0n, deny: Permission.VIEW_CHANNEL },
    ] satisfies ImportedOverwrite[]);
    expect(plan.channels[0]?.isPrivate).toBe(true);
  });

  it('the preview matches its schema', () => {
    const plan = convertDiscordTemplate(fixture('bot-support'), NO_CAPS);
    const preview = importPreview(plan, NO_CAPS);
    expect(importPreviewSchema.parse(JSON.parse(JSON.stringify(preview)))).toEqual(preview);
    // Top to bottom.
    expect(preview.roles[0]?.name).toBe('Founder');
    expect(preview.channels.some((c) => c.private)).toBe(true);
  });
});

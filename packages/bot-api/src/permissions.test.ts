import {
  ALL_PERMISSIONS,
  computePermissions,
  DiscordPermission,
  type DiscordPermissionName,
  type GuildContext,
  Permission,
  type PermissionName,
} from '@klang/shared';
import { PermissionFlagsBits } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import { compatId } from './ids.js';
import {
  ALL_DISCORD_BITS,
  flattenOverwrites,
  fromApiOverwriteBits,
  fromDiscordBits,
  parsePermissionBits,
  permissionString,
  resolvedDiscordBits,
  SYNTHESIZED_BITS,
  SYNTHESIZED_DISCORD_BITS,
  toApiOverwrite,
  toDiscordBits,
  TRANSLATED_DISCORD_BITS,
  UNTRANSLATED_DISCORD_BITS,
  type OverwriteSource,
} from './permissions.js';
import { CONTEXT, EVERYONE_ID, GUILD_ID, MOD_ROLE_ID, ANA_ID } from './testing/fixtures.js';
import { randomBigInt, seeded } from './testing/random.js';

const D = DiscordPermission;
const K = Permission;
const bitCount = (bits: bigint): number => bits.toString(2).replaceAll('0', '').length;

/** docs/12, 9.1: every Klang bit and the Discord bit it goes out as. */
const TABLE: [PermissionName, DiscordPermissionName][] = [
  ['CREATE_INVITE', 'CREATE_INSTANT_INVITE'],
  ['KICK_MEMBERS', 'KICK_MEMBERS'],
  ['BAN_MEMBERS', 'BAN_MEMBERS'],
  ['ADMINISTRATOR', 'ADMINISTRATOR'],
  ['MANAGE_CHANNELS', 'MANAGE_CHANNELS'],
  ['MANAGE_GUILD', 'MANAGE_GUILD'],
  ['ADD_REACTIONS', 'ADD_REACTIONS'],
  ['VIEW_AUDIT_LOG', 'VIEW_AUDIT_LOG'],
  ['PRIORITY_SPEAKER', 'PRIORITY_SPEAKER'],
  ['VIDEO', 'STREAM'],
  ['SCREEN_SHARE', 'STREAM'],
  ['VIEW_CHANNEL', 'VIEW_CHANNEL'],
  ['SEND_MESSAGES', 'SEND_MESSAGES'],
  ['MANAGE_MESSAGES', 'MANAGE_MESSAGES'],
  ['ATTACH_FILES', 'ATTACH_FILES'],
  ['MENTION_EVERYONE', 'MENTION_EVERYONE'],
  ['VIEW_GUILD_INSIGHTS', 'VIEW_GUILD_INSIGHTS'],
  ['CONNECT', 'CONNECT'],
  ['SPEAK', 'SPEAK'],
  ['MUTE_MEMBERS', 'MUTE_MEMBERS'],
  ['DEAFEN_MEMBERS', 'DEAFEN_MEMBERS'],
  ['MOVE_MEMBERS', 'MOVE_MEMBERS'],
  ['CHANGE_NICKNAME', 'CHANGE_NICKNAME'],
  ['MANAGE_NICKNAMES', 'MANAGE_NICKNAMES'],
  ['MANAGE_ROLES', 'MANAGE_ROLES'],
  ['MANAGE_WEBHOOKS', 'MANAGE_WEBHOOKS'],
  ['MANAGE_GUILD_EXPRESSIONS', 'MANAGE_GUILD_EXPRESSIONS'],
  ['MANAGE_THREADS', 'MANAGE_THREADS'],
  ['CREATE_THREADS', 'CREATE_PUBLIC_THREADS'],
  ['SEND_MESSAGES_IN_THREADS', 'SEND_MESSAGES_IN_THREADS'],
  ['MODERATE_MEMBERS', 'MODERATE_MEMBERS'],
  ['PIN_MESSAGES', 'PIN_MESSAGES'],
  ['USE_APPLICATION_COMMANDS', 'USE_APPLICATION_COMMANDS'],
];

/** Discord's bits with no pair that are zero unless a bot wrote them (docs/04). */
const ZERO_UNLESS_WRITTEN: DiscordPermissionName[] = [
  'SEND_TTS_MESSAGES',
  'REQUEST_TO_SPEAK',
  'MANAGE_EVENTS',
  'CREATE_PRIVATE_THREADS',
  'USE_EXTERNAL_STICKERS',
  'USE_EMBEDDED_ACTIVITIES',
  'VIEW_CREATOR_MONETIZATION_ANALYTICS',
  'USE_SOUNDBOARD',
  'CREATE_EVENTS',
  'USE_EXTERNAL_SOUNDS',
  'SEND_VOICE_MESSAGES',
  'SET_VOICE_CHANNEL_STATUS',
  'USE_EXTERNAL_APPS',
];

/** A random valid Discord bitfield. */
function randomDiscord(random: () => number): bigint {
  return randomBigInt(random, 1n << 64n) & ALL_DISCORD_BITS;
}

describe('the bit sets (docs/12, 9.1)', () => {
  it('Discord defines bits 0 to 52 without 47, as discord-api-types', () => {
    const fromTypes = Object.values(PermissionFlagsBits).reduce((all, bit) => all | bit, 0n);
    expect(ALL_DISCORD_BITS).toBe(fromTypes);
    expect(bitCount(ALL_DISCORD_BITS)).toBe(52);
    expect(ALL_DISCORD_BITS & (1n << 47n)).toBe(0n);
  });

  it('32 translated, 20 without a pair, 7 of them synthesized (0.0.26: commands are ours)', () => {
    expect(bitCount(TRANSLATED_DISCORD_BITS)).toBe(32);
    expect(bitCount(UNTRANSLATED_DISCORD_BITS)).toBe(20);
    expect(bitCount(SYNTHESIZED_DISCORD_BITS)).toBe(7);
    expect(SYNTHESIZED_DISCORD_BITS & ~UNTRANSLATED_DISCORD_BITS).toBe(0n);
    const zero = ZERO_UNLESS_WRITTEN.reduce((all, name) => all | D[name], 0n);
    expect(zero | SYNTHESIZED_DISCORD_BITS).toBe(UNTRANSLATED_DISCORD_BITS);
  });

  it('every Klang permission has its Discord pair', () => {
    expect(new Set(TABLE.map(([klang]) => klang))).toEqual(new Set(Object.keys(K)));
  });
});

describe('toDiscordBits (going out)', () => {
  it.each(TABLE)('Klang %s goes out as Discord %s', (klang, discord) => {
    expect(toDiscordBits(K[klang], 0n)).toBe(D[discord]);
  });

  it('the crossed nickname bits stay crossed', () => {
    expect(toDiscordBits(K.MANAGE_NICKNAMES, 0n)).toBe(1n << 27n);
    expect(toDiscordBits(K.CHANGE_NICKNAME, 0n)).toBe(1n << 26n);
  });

  it('STREAM with the camera or the screen, or both', () => {
    expect(toDiscordBits(K.VIDEO | K.SCREEN_SHARE, 0n)).toBe(D.STREAM);
  });

  it('synthesizes the 7 bits when nobody wrote compat', () => {
    expect(toDiscordBits(K.SEND_MESSAGES, null)).toBe(
      D.SEND_MESSAGES | D.EMBED_LINKS | D.SEND_POLLS | D.USE_EXTERNAL_EMOJIS,
    );
    expect(toDiscordBits(K.VIEW_CHANNEL, null)).toBe(
      D.VIEW_CHANNEL | D.READ_MESSAGE_HISTORY | D.USE_EXTERNAL_EMOJIS,
    );
    expect(toDiscordBits(K.SPEAK, null)).toBe(D.SPEAK | D.USE_VAD | D.USE_EXTERNAL_EMOJIS);
    expect(toDiscordBits(K.MANAGE_GUILD_EXPRESSIONS, null)).toBe(
      D.MANAGE_GUILD_EXPRESSIONS | D.CREATE_GUILD_EXPRESSIONS | D.USE_EXTERNAL_EMOJIS,
    );
    expect(toDiscordBits(K.MANAGE_MESSAGES, null) & D.BYPASS_SLOWMODE).toBe(D.BYPASS_SLOWMODE);
    expect(toDiscordBits(K.MANAGE_CHANNELS, null) & D.BYPASS_SLOWMODE).toBe(D.BYPASS_SLOWMODE);
    expect(toDiscordBits(K.SEND_MESSAGES, null) & D.BYPASS_SLOWMODE).toBe(0n);
  });

  it('nothing comes out of nothing, not even the external emojis', () => {
    expect(toDiscordBits(0n, null)).toBe(0n);
  });

  it('the 13 others are zero unless written', () => {
    const everything = toDiscordBits(ALL_PERMISSIONS, null);
    for (const name of ZERO_UNLESS_WRITTEN) expect(everything & D[name]).toBe(0n);
    expect(everything & SYNTHESIZED_DISCORD_BITS).toBe(SYNTHESIZED_DISCORD_BITS);
  });

  it('with compat written, the bits without a pair are compat’s and nothing is synthesized', () => {
    expect(toDiscordBits(K.SEND_MESSAGES, 0n)).toBe(D.SEND_MESSAGES);
    expect(toDiscordBits(K.SEND_MESSAGES, D.SEND_TTS_MESSAGES)).toBe(
      D.SEND_MESSAGES | D.SEND_TTS_MESSAGES,
    );
    // A translated bit hidden in compat never comes out from there.
    expect(toDiscordBits(0n, D.ADMINISTRATOR | D.EMBED_LINKS)).toBe(D.EMBED_LINKS);
  });

  it('an overwrite never carries the external emojis, and synthesizes the rest the same', () => {
    expect(toDiscordBits(K.SEND_MESSAGES, null, 'overwrite')).toBe(
      D.SEND_MESSAGES | D.EMBED_LINKS | D.SEND_POLLS,
    );
    expect(toDiscordBits(0n, null, 'overwrite')).toBe(0n);
  });

  it('describes the synthesized table as docs/04 does', () => {
    expect(SYNTHESIZED_BITS.map((entry) => entry.name).sort()).toEqual(
      [
        'BYPASS_SLOWMODE',
        'CREATE_GUILD_EXPRESSIONS',
        'EMBED_LINKS',
        'READ_MESSAGE_HISTORY',
        'SEND_POLLS',
        'USE_EXTERNAL_EMOJIS',
        'USE_VAD',
      ].sort(),
    );
  });
});

describe('fromDiscordBits (coming in)', () => {
  it('splits Klang’s bits from the ones kept in compat', () => {
    expect(fromDiscordBits(D.STREAM | D.SEND_TTS_MESSAGES | D.VIEW_CHANNEL)).toEqual({
      klang: K.VIDEO | K.SCREEN_SHARE | K.VIEW_CHANNEL,
      compat: D.SEND_TTS_MESSAGES,
    });
  });

  it('CREATE_GUILD_EXPRESSIONS is never translated coming in (ours would give too much)', () => {
    expect(fromDiscordBits(D.CREATE_GUILD_EXPRESSIONS)).toEqual({
      klang: 0n,
      compat: D.CREATE_GUILD_EXPRESSIONS,
    });
  });

  it('USE_APPLICATION_COMMANDS is a pair of its own since 0.0.26, not SEND_MESSAGES', () => {
    expect(fromDiscordBits(D.USE_APPLICATION_COMMANDS)).toEqual({
      klang: K.USE_APPLICATION_COMMANDS,
      compat: 0n,
    });
    // Writing without commands, and commands without writing, both come back as written.
    expect(fromDiscordBits(D.SEND_MESSAGES).klang).toBe(K.SEND_MESSAGES);
    expect(toDiscordBits(K.SEND_MESSAGES, null) & D.USE_APPLICATION_COMMANDS).toBe(0n);
    expect(toDiscordBits(K.USE_APPLICATION_COMMANDS, null)).toBe(
      D.USE_APPLICATION_COMMANDS | D.USE_EXTERNAL_EMOJIS,
    );
    // A 0.0.25 managed role kept bit 31 in compat: it no longer comes out from there (migration
    // 0074 moved it to Klang's 17).
    expect(toDiscordBits(0n, D.USE_APPLICATION_COMMANDS)).toBe(0n);
    expect(toDiscordBits(K.USE_APPLICATION_COMMANDS, D.USE_APPLICATION_COMMANDS)).toBe(
      D.USE_APPLICATION_COMMANDS,
    );
  });

  it('PIN_MESSAGES doesn’t follow MANAGE_MESSAGES for a bot (that’s only for old templates)', () => {
    expect(fromDiscordBits(D.MANAGE_MESSAGES).klang).toBe(K.MANAGE_MESSAGES);
  });

  it('drops bits Discord doesn’t define', () => {
    expect(fromDiscordBits((1n << 47n) | (1n << 60n))).toEqual({ klang: 0n, compat: 0n });
  });

  it('round trip: a bot reads back the same number it wrote (10 000 random bitfields)', () => {
    const random = seeded(4);
    for (let i = 0; i < 10_000; i++) {
      const written = randomDiscord(random);
      const { klang, compat } = fromDiscordBits(written);
      expect(toDiscordBits(klang, compat)).toBe(written);
      expect(fromApiOverwriteBits(written, 0n).allow).toBe(klang);
    }
  });

  it('round trip from Klang: every Klang bitfield comes back (10 000 random ones)', () => {
    const random = seeded(5);
    for (let i = 0; i < 10_000; i++) {
      const klang = randomBigInt(random, 1n << 64n) & ALL_PERMISSIONS;
      // The one asymmetry: STREAM is the camera and the screen together (docs/12, 9.1).
      const stream = K.VIDEO | K.SCREEN_SHARE;
      const expected = (klang & stream) === 0n ? klang : klang | stream;
      expect(fromDiscordBits(toDiscordBits(klang, null)).klang).toBe(expected);
    }
  });
});

describe('compat never grants anything (docs/04)', () => {
  const guild: GuildContext = {
    type: 'server',
    ownerId: '999',
    everyoneRole: { id: EVERYONE_ID, permissions: K.VIEW_CHANNEL, position: 0 },
  };

  it('the resolver gives the same with any compat (5000 random roles)', () => {
    const random = seeded(6);
    for (let i = 0; i < 5000; i++) {
      const written = randomDiscord(random);
      const { klang } = fromDiscordBits(written);
      const member = {
        userId: ANA_ID,
        roles: [{ id: MOD_ROLE_ID, permissions: klang, position: 1 }],
      };
      const computed = computePermissions({ member, guild });
      // Only Klang's bits are read: the same result as a role written without compat.
      const withoutCompat = fromDiscordBits(written & TRANSLATED_DISCORD_BITS).klang;
      expect(computed).toBe(
        computePermissions({
          member: {
            ...member,
            roles: [{ id: MOD_ROLE_ID, permissions: withoutCompat, position: 1 }],
          },
          guild,
        }),
      );
      // And what a bot reads as resolved never carries a compat-only bit.
      const zero = ZERO_UNLESS_WRITTEN.reduce((all, name) => all | D[name], 0n);
      expect(resolvedDiscordBits(computed) & zero).toBe(0n);
    }
  });

  it('a role that only has compat bits grants nothing in Klang', () => {
    const { klang, compat } = fromDiscordBits(UNTRANSLATED_DISCORD_BITS);
    expect(klang).toBe(0n);
    expect(compat).toBe(UNTRANSLATED_DISCORD_BITS);
    const member = {
      userId: ANA_ID,
      roles: [{ id: MOD_ROLE_ID, permissions: klang, position: 1 }],
    };
    expect(computePermissions({ member, guild })).toBe(K.VIEW_CHANNEL);
  });

  it('resolved permissions are Klang’s plus the synthesized ones', () => {
    expect(resolvedDiscordBits(K.VIEW_CHANNEL | K.SEND_MESSAGES)).toBe(
      toDiscordBits(K.VIEW_CHANNEL | K.SEND_MESSAGES, null),
    );
  });
});

describe('parsing and printing', () => {
  it('permission strings and what a link or a body sends', () => {
    expect(permissionString(D.ADMINISTRATOR)).toBe('8');
    expect(parsePermissionBits('8')).toBe(8n);
    expect(parsePermissionBits(8)).toBe(8n);
    expect(parsePermissionBits('18446744073709551615')).toBe((1n << 64n) - 1n);
    for (const bad of ['', '-1', '1.5', 'x', '18446744073709551616', -1, 1.5, 2 ** 60, null, {}]) {
      expect(parsePermissionBits(bad)).toBeNull();
    }
  });
});

describe('overwrites', () => {
  const role = (id: string, allow: bigint, deny: bigint, extra: Partial<OverwriteSource> = {}) => ({
    id,
    type: 'role' as const,
    allow,
    deny,
    ...extra,
  });

  it('without a category, the channel’s as they are', () => {
    const own = [role(MOD_ROLE_ID, K.SEND_MESSAGES, 0n)];
    expect(flattenOverwrites(undefined, own)).toEqual(own);
    expect(flattenOverwrites(null, own)).toEqual(own);
    expect(flattenOverwrites([], own)).toEqual(own);
  });

  it('a closed category closes the channel (one layer)', () => {
    const flat = flattenOverwrites([role(EVERYONE_ID, 0n, K.VIEW_CHANNEL)], []);
    expect(flat).toEqual([
      {
        id: EVERYONE_ID,
        type: 'role',
        allow: 0n,
        deny: K.VIEW_CHANNEL,
        compatAllow: null,
        compatDeny: null,
      },
    ]);
  });

  it('merges the compat columns with the same rule, and keeps the member type', () => {
    const flat = flattenOverwrites(
      [
        role(EVERYONE_ID, 0n, 0n, { compatAllow: D.SEND_TTS_MESSAGES, compatDeny: 0n }),
        { id: ANA_ID, type: 'member', allow: K.SPEAK, deny: 0n },
      ],
      [role(MOD_ROLE_ID, 0n, 0n, { compatAllow: null, compatDeny: D.SEND_TTS_MESSAGES })],
    );
    const byId = new Map(flat.map((ow) => [ow.id, ow]));
    // The channel denies TTS somewhere: the inherited allow is lost, as with Klang's bits.
    expect(byId.get(EVERYONE_ID)).toBeUndefined();
    expect(byId.get(MOD_ROLE_ID)).toEqual({
      id: MOD_ROLE_ID,
      type: 'role',
      allow: 0n,
      deny: 0n,
      compatAllow: 0n,
      compatDeny: D.SEND_TTS_MESSAGES,
    });
    expect(byId.get(ANA_ID)?.type).toBe('member');
    expect(byId.get(ANA_ID)?.compatAllow).toBeNull();
  });

  it('an inherited compat allow stays when the channel denies nothing', () => {
    const flat = flattenOverwrites(
      [role(EVERYONE_ID, 0n, 0n, { compatAllow: D.SEND_TTS_MESSAGES })],
      [role(MOD_ROLE_ID, K.SEND_MESSAGES, 0n)],
    );
    expect(flat.find((ow) => ow.id === EVERYONE_ID)?.compatAllow).toBe(D.SEND_TTS_MESSAGES);
  });

  it('goes out with @everyone as the guild, translated, and compat when written', () => {
    const allow = K.SEND_MESSAGES | K.USE_APPLICATION_COMMANDS;
    expect(toApiOverwrite(CONTEXT, role(EVERYONE_ID, allow, K.VIEW_CHANNEL))).toEqual({
      id: compatId(GUILD_ID),
      type: 0,
      allow: String(D.SEND_MESSAGES | D.EMBED_LINKS | D.USE_APPLICATION_COMMANDS | D.SEND_POLLS),
      deny: String(D.VIEW_CHANNEL | D.READ_MESSAGE_HISTORY),
    });
    const memberOw = toApiOverwrite(CONTEXT, {
      id: ANA_ID,
      type: 'member',
      allow: K.SEND_MESSAGES,
      deny: 0n,
      compatAllow: D.SEND_TTS_MESSAGES,
      compatDeny: 0n,
    });
    expect(memberOw.type).toBe(1);
    expect(memberOw.allow).toBe(String(D.SEND_MESSAGES | D.SEND_TTS_MESSAGES));
    expect(memberOw.deny).toBe('0');
  });

  it('what a bot writes on an overwrite comes back the same', () => {
    const allow = D.SEND_MESSAGES | D.SEND_TTS_MESSAGES;
    const deny = D.STREAM | D.USE_EXTERNAL_STICKERS;
    const stored = fromApiOverwriteBits(allow, deny);
    expect(stored).toEqual({
      allow: K.SEND_MESSAGES,
      deny: K.VIDEO | K.SCREEN_SHARE,
      compatAllow: D.SEND_TTS_MESSAGES,
      compatDeny: D.USE_EXTERNAL_STICKERS,
    });
    const back = toApiOverwrite(CONTEXT, { id: ANA_ID, type: 'member', ...stored });
    expect([back.allow, back.deny]).toEqual([String(allow), String(deny)]);
  });
});

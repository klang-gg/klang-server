import {
  DISCORD_PERMISSION_MAP,
  DiscordPermission,
  Permission,
  fromDiscordPermissions,
  grantableDiscordPermissions,
  type DiscordPermissionName,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  BOT_PERMISSION_GROUPS,
  parseDiscordBits,
  permissionsToGrant,
  requestedPermissions,
} from './bots.js';

const D = DiscordPermission;
const options = BOT_PERMISSION_GROUPS.flatMap((group) => group.options);

describe('BOT_PERMISSION_GROUPS', () => {
  it('offers every Discord bit that does something in Klang, once', () => {
    const offered = new Set(options.map((option) => option.bit));
    expect(offered.size).toBe(options.length);
    const translated = (Object.keys(DISCORD_PERMISSION_MAP) as DiscordPermissionName[]).filter(
      (name) => DISCORD_PERMISSION_MAP[name].length > 0,
    );
    // Priority speaker and deafening exist in Klang but aren't in the role editor either.
    const notInTheEditor = new Set<DiscordPermissionName>(['PRIORITY_SPEAKER', 'DEAFEN_MEMBERS']);
    for (const name of translated) {
      if (notInTheEditor.has(name)) continue;
      expect(offered.has(DiscordPermission[name]), name).toBe(true);
    }
  });

  it('offers nothing that grants nothing', () => {
    for (const option of options) expect(fromDiscordPermissions(option.bit)).not.toBe(0n);
  });
});

describe('parseDiscordBits', () => {
  it('reads the link’s decimal, and nothing from what isn’t one', () => {
    expect(parseDiscordBits('2048')).toBe(D.SEND_MESSAGES);
    expect(parseDiscordBits('8')).toBe(D.ADMINISTRATOR);
    expect(parseDiscordBits(null)).toBe(0n);
    expect(parseDiscordBits('abc')).toBe(0n);
    expect(parseDiscordBits('-1')).toBe(0n);
  });
});

describe('requestedPermissions', () => {
  it('only the requested ones, grouped, and counts the ones without an equivalent', () => {
    const { groups, withoutEquivalent } = requestedPermissions(
      D.SEND_MESSAGES | D.EMBED_LINKS | D.READ_MESSAGE_HISTORY | D.STREAM,
    );
    expect(groups.map((group) => group.title)).toEqual(['text', 'voice']);
    expect(groups[0]?.options.map((option) => option.key)).toEqual(['sendMessages']);
    expect(groups[1]?.options.map((option) => option.key)).toEqual(['stream']);
    expect(withoutEquivalent).toBe(2);
  });

  it('nothing asked, nothing shown', () => {
    expect(requestedPermissions(0n)).toEqual({ groups: [], withoutEquivalent: 0 });
  });
});

describe('permissionsToGrant', () => {
  const requested = D.SEND_MESSAGES | D.KICK_MEMBERS | D.EMBED_LINKS;

  it('what’s ticked of what was asked, plus the bits without an equivalent', () => {
    const all = grantableDiscordPermissions(Permission.ADMINISTRATOR);
    expect(permissionsToGrant(requested, D.SEND_MESSAGES, all)).toBe(
      D.SEND_MESSAGES | D.EMBED_LINKS,
    );
    // Ticking something that wasn't asked doesn't add it.
    expect(permissionsToGrant(requested, D.SEND_MESSAGES | D.BAN_MEMBERS, all)).toBe(
      D.SEND_MESSAGES | D.EMBED_LINKS,
    );
  });

  it('never what the installer can’t give (installing never escalates)', () => {
    const mine = grantableDiscordPermissions(Permission.SEND_MESSAGES | Permission.VIEW_CHANNEL);
    const granted = permissionsToGrant(requested, requested, mine);
    expect(granted & D.KICK_MEMBERS).toBe(0n);
    expect(granted & D.SEND_MESSAGES).toBe(D.SEND_MESSAGES);
  });
});

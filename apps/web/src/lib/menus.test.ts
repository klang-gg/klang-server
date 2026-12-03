import { Permission, type GuildRole } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  channelMenuEntries,
  userMenuEntries,
  serverMenuEntries,
  manageableRoles,
  serversToInvite,
  type ChannelMenuEntries,
  type UserMenuEntries,
  type ServerMenuEntries,
} from './menus.js';
import type { ChannelVoice } from './voice-status.js';

// Typed so that renaming the fields follows into these test values too.
type UserInput = Parameters<typeof userMenuEntries>[0];
type InviteInput = Parameters<typeof serversToInvite<{ readonly id: string }>>[0];
const userEntries = (expected: Partial<UserMenuEntries>) => expected;
const channelEntries = (expected: Partial<ChannelMenuEntries>) => expected;
const serverEntries = (expected: Partial<ServerMenuEntries>) => expected;

const permissions = (...bits: bigint[]): string => bits.reduce((a, b) => a | b, 0n).toString();

function role(id: string, position: number, extra: Partial<GuildRole> = {}): GuildRole {
  return {
    id,
    guildId: 'g',
    name: id,
    color: 0,
    permissions: '0',
    position,
    hoist: false,
    mentionable: false,
    isEveryone: false,
    ...extra,
  };
}

const ROLES = [
  role('everyone', 0, { isEveryone: true }),
  role('member', 1),
  role('moderador', 5),
  role('admin', 9),
];

function server(myRoles: string[], myPermissions: string, ownerId = 'owner') {
  return {
    ownerId,
    permissions: myPermissions,
    roles: ROLES,
    me: { roleIds: myRoles, nickname: null, joinedAt: '2026-10-01T00:00:00Z' },
  };
}

const BASE: UserInput = { myId: 'yo', userId: 'ana', friendship: 'none', canMention: true };

describe('userMenuEntries', () => {
  const base = BASE;

  it('outside a server: message, friendship, block and report; no moderation', () => {
    const e = userMenuEntries(base);
    expect(e).toMatchObject(
      userEntries({
        message: true,
        friendship: 'add',
        block: 'block',
        report: true,
        kick: false,
        ban: false,
        roles: [],
      }),
    );
  });

  it('the friendship says what fits according to how it is', () => {
    expect(userMenuEntries({ ...base, friendship: 'received' }).friendship).toBe('accept');
    expect(userMenuEntries({ ...base, friendship: 'sent' }).friendship).toBe('cancel');
    expect(userMenuEntries({ ...base, friendship: 'friends' }).friendship).toBe('remove');
    const blocked = userMenuEntries({ ...base, friendship: 'blocked' });
    expect(blocked.friendship).toBeNull();
    expect(blocked.block).toBe('unblock');
    expect(blocked.message).toBe(false);
  });

  it('a bot has no friendship, but is messaged, blocked and reported like anyone', () => {
    const e = userMenuEntries({ ...base, isBot: true });
    expect(e).toMatchObject(
      userEntries({ message: true, friendship: null, block: 'block', report: true }),
    );
  });

  it('with yourself, neither message, nor friendship, nor report', () => {
    const e = userMenuEntries({ ...base, userId: 'yo' });
    expect(e).toMatchObject(
      userEntries({ message: false, friendship: null, block: null, report: false }),
    );
  });

  it('without permissions in the server, kick, ban and roles do not show', () => {
    const e = userMenuEntries({
      ...base,
      inServer: {
        server: server(['member'], permissions(Permission.SEND_MESSAGES)),
        theirRoles: [],
      },
    });
    expect(e.kick).toBe(false);
    expect(e.ban).toBe(false);
    expect(e.roles).toEqual([]);
  });

  it('a moderator moderates whoever is below, not at their height or higher', () => {
    const mod = server(
      ['moderador'],
      permissions(Permission.KICK_MEMBERS, Permission.BAN_MEMBERS, Permission.MANAGE_ROLES),
    );
    const below = userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['member'] } });
    expect(below.kick).toBe(true);
    expect(below.ban).toBe(true);
    // Only the roles below theirs, from highest to lowest, without @everyone.
    expect(below.roles.map((r) => r.id)).toEqual(['member']);

    const same = userMenuEntries({
      ...base,
      inServer: { server: mod, theirRoles: ['moderador'] },
    });
    expect(same.kick).toBe(false);
    const above = userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['admin'] } });
    expect(above.ban).toBe(false);
  });

  it('the owner is never moderated; the owner moderates anyone', () => {
    const admin = server(['admin'], permissions(Permission.ADMINISTRATOR, Permission.KICK_MEMBERS));
    const toOwner = userMenuEntries({
      ...base,
      userId: 'owner',
      inServer: { server: admin, theirRoles: [] },
    });
    expect(toOwner.kick).toBe(false);

    const asOwner = userMenuEntries({
      ...base,
      myId: 'owner',
      inServer: {
        server: server([], permissions(Permission.KICK_MEMBERS)),
        theirRoles: ['admin'],
      },
    });
    expect(asOwner.kick).toBe(true);
  });

  it('without knowing their roles (not a member), they are not moderated', () => {
    const mod = server(['moderador'], permissions(Permission.KICK_MEMBERS));
    const e = userMenuEntries({ ...base, inServer: { server: mod, theirRoles: null } });
    expect(e.kick).toBe(false);
  });

  it('only the owner transfers the server, to another member who isn’t a guest', () => {
    const owned = { server: server([], permissions(Permission.ADMINISTRATOR)), theirRoles: [] };
    expect(userMenuEntries({ ...base, myId: 'owner', inServer: owned }).transferOwnership).toBe(
      true,
    );
    // An administrator isn't the owner.
    expect(userMenuEntries({ ...base, inServer: owned }).transferOwnership).toBe(false);
    // Not to yourself, not to a guest, not to someone who isn't a member, not outside a server.
    expect(
      userMenuEntries({ ...base, myId: 'owner', userId: 'owner', inServer: owned })
        .transferOwnership,
    ).toBe(false);
    expect(
      userMenuEntries({ ...base, myId: 'owner', isAnonymous: true, inServer: owned })
        .transferOwnership,
    ).toBe(false);
    expect(
      userMenuEntries({ ...base, myId: 'owner', inServer: { ...owned, theirRoles: null } })
        .transferOwnership,
    ).toBe(false);
    expect(userMenuEntries({ ...base, myId: 'owner' }).transferOwnership).toBe(false);
    // Nor to a bot (docs/12, 11.4).
    expect(
      userMenuEntries({ ...base, myId: 'owner', isBot: true, inServer: owned }).transferOwnership,
    ).toBe(false);
  });
});

describe('timing out from a person’s menu', () => {
  const base = BASE;
  const ROLES_WITH_ADMIN = [
    ...ROLES.slice(0, 3),
    role('admin', 9, { permissions: Permission.ADMINISTRATOR.toString() }),
    role('jefe', 3, { permissions: Permission.ADMINISTRATOR.toString() }),
  ];
  const withRoles = (myRoles: string[], myPermissions: string, ownerId = 'owner') => ({
    ...server(myRoles, myPermissions, ownerId),
    roles: ROLES_WITH_ADMIN,
  });

  it('with MODERATE_MEMBERS, whoever is below', () => {
    const mod = withRoles(['moderador'], permissions(Permission.MODERATE_MEMBERS));
    expect(
      userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['member'] } }).timeout,
    ).toBe(true);
  });

  it('not at their height or higher, nor the owner, nor oneself', () => {
    const mod = withRoles(['moderador'], permissions(Permission.MODERATE_MEMBERS));
    expect(
      userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['moderador'] } }).timeout,
    ).toBe(false);
    expect(
      userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['admin'] } }).timeout,
    ).toBe(false);
    expect(
      userMenuEntries({ ...base, userId: 'owner', inServer: { server: mod, theirRoles: [] } })
        .timeout,
    ).toBe(false);
    expect(
      userMenuEntries({ ...base, userId: 'yo', inServer: { server: mod, theirRoles: [] } }).timeout,
    ).toBe(false);
  });

  it('never an administrator, even if below', () => {
    const mod = withRoles(['moderador'], permissions(Permission.MODERATE_MEMBERS));
    expect(
      userMenuEntries({ ...base, inServer: { server: mod, theirRoles: ['jefe'] } }).timeout,
    ).toBe(false);
  });

  it('without the permission, no; the owner, whoever is not an administrator', () => {
    const without = withRoles(['moderador'], permissions(Permission.KICK_MEMBERS));
    expect(
      userMenuEntries({ ...base, inServer: { server: without, theirRoles: ['member'] } }).timeout,
    ).toBe(false);
    const owner = withRoles([], permissions(Permission.MODERATE_MEMBERS), 'yo');
    expect(
      userMenuEntries({ ...base, inServer: { server: owner, theirRoles: ['member'] } }).timeout,
    ).toBe(true);
  });
});

describe('changing the nickname from a person’s menu', () => {
  const base = BASE;

  it('yours, with CHANGE_NICKNAME; MANAGE_NICKNAMES alone is not enough for yours', () => {
    const withIt = server(['member'], permissions(Permission.CHANGE_NICKNAME));
    const without = server(['moderador'], permissions(Permission.MANAGE_NICKNAMES));
    const mine = (s: ReturnType<typeof server>) =>
      userMenuEntries({ ...base, userId: 'yo', inServer: { server: s, theirRoles: [] } }).nickname;
    expect(mine(withIt)).toBe(true);
    expect(mine(without)).toBe(false);
  });

  it('someone else’s, with MANAGE_NICKNAMES and above; not at their height, higher nor the owner', () => {
    const mod = server(['moderador'], permissions(Permission.MANAGE_NICKNAMES));
    const theirs = (theirRoles: string[], userId = 'ana') =>
      userMenuEntries({
        ...base,
        userId,
        inServer: { server: mod, theirRoles },
      }).nickname;
    expect(theirs(['member'])).toBe(true);
    expect(theirs([])).toBe(true);
    expect(theirs(['moderador'])).toBe(false);
    expect(theirs(['admin'])).toBe(false);
    expect(theirs([], 'owner')).toBe(false);
  });

  it('without MANAGE_NICKNAMES, nobody’s; without knowing their roles, neither; the owner, everyone’s', () => {
    const without = server(['moderador'], permissions(Permission.CHANGE_NICKNAME));
    expect(
      userMenuEntries({ ...base, inServer: { server: without, theirRoles: ['member'] } }).nickname,
    ).toBe(false);
    const mod = server(['moderador'], permissions(Permission.MANAGE_NICKNAMES));
    expect(userMenuEntries({ ...base, inServer: { server: mod, theirRoles: null } }).nickname).toBe(
      false,
    );
    const owner = server([], permissions(Permission.MANAGE_NICKNAMES), 'yo');
    expect(
      userMenuEntries({ ...base, inServer: { server: owner, theirRoles: ['admin'] } }).nickname,
    ).toBe(true);
  });

  it('outside a server there are no nicknames', () => {
    expect(userMenuEntries(base).nickname).toBe(false);
    expect(userMenuEntries({ ...base, userId: 'yo' }).nickname).toBe(false);
  });
});

describe('manageableRoles', () => {
  it('the owner, all except @everyone', () => {
    const roles = manageableRoles(server([], '0', 'yo'), 'yo');
    expect(roles.map((r) => r.id)).toEqual(['admin', 'moderador', 'member']);
  });
});

describe('channelMenuEntries', () => {
  const noManage = { permissions: permissions(Permission.SEND_MESSAGES) };
  const manage = { permissions: permissions(Permission.MANAGE_CHANNELS) };
  const text = { type: 'text' as const, permissions: permissions(Permission.CREATE_INVITE) };

  it('without managing channels: neither edit nor delete', () => {
    const e = channelMenuEntries({ server: noManage, channel: text, unread: true });
    expect(e).toMatchObject(
      channelEntries({
        markRead: true,
        mute: true,
        invite: true,
        copyLink: true,
        edit: false,
        delete: false,
      }),
    );
  });

  it('mark as read only with something unread', () => {
    expect(channelMenuEntries({ server: noManage, channel: text, unread: false }).markRead).toBe(
      false,
    );
    expect(channelMenuEntries({ server: noManage, channel: text, unread: true }).openChat).toBe(
      false,
    );
  });

  it('a voice channel has chat: open it, mark it as read and its link', () => {
    const voice = { type: 'voice' as const, permissions: '0' };
    const e = channelMenuEntries({ server: manage, channel: voice, unread: true });
    expect(e.openChat).toBe(true);
    expect(e.markRead).toBe(true);
    expect(e.mute).toBe(true);
    expect(e.copyLink).toBe(true);
    expect(e.invite).toBe(false);
    expect(e.edit).toBe(true);
    expect(channelMenuEntries({ server: manage, channel: voice, unread: false }).markRead).toBe(
      false,
    );
  });

  it('a category: create a channel inside with permission, mute it, without invite or link', () => {
    const category = {
      type: 'category' as const,
      permissions: permissions(Permission.CREATE_INVITE),
    };
    const e = channelMenuEntries({ server: manage, channel: category, unread: false });
    expect(e).toMatchObject(
      channelEntries({
        createChannel: true,
        openChat: false,
        mute: true,
        invite: false,
        copyLink: false,
        delete: true,
      }),
    );
  });
});

describe('serverMenuEntries', () => {
  const entry = { permissions: permissions(Permission.CREATE_INVITE) };

  it('someone without permissions: invite (if the channel allows), leave and report; neither settings nor create', () => {
    const e = serverMenuEntries({
      server: { ownerId: 'owner', permissions: permissions(Permission.SEND_MESSAGES) },
      myId: 'yo',
      unread: false,
      entryChannel: entry,
    });
    expect(e).toMatchObject(
      serverEntries({
        markRead: false,
        invite: true,
        settings: false,
        createChannel: false,
        leave: true,
        report: true,
      }),
    );
  });

  it('the owner cannot leave; sees the settings', () => {
    const e = serverMenuEntries({
      server: { ownerId: 'yo', permissions: permissions(Permission.MANAGE_GUILD) },
      myId: 'yo',
      unread: true,
      entryChannel: null,
    });
    expect(e).toMatchObject(
      serverEntries({ markRead: true, invite: false, settings: true, leave: false }),
    );
  });

  it('changing your nickname, only with CHANGE_NICKNAME', () => {
    const withPermissions = (serverPermissions: string) =>
      serverMenuEntries({
        server: { ownerId: 'owner', permissions: serverPermissions },
        myId: 'yo',
        unread: false,
        entryChannel: null,
      }).nickname;
    expect(withPermissions(permissions(Permission.CHANGE_NICKNAME))).toBe(true);
    expect(
      withPermissions(permissions(Permission.SEND_MESSAGES, Permission.MANAGE_NICKNAMES)),
    ).toBe(false);
  });
});

describe('serversToInvite', () => {
  const allowed = permissions(Permission.CREATE_INVITE);
  const denied = permissions(Permission.SEND_MESSAGES);
  const candidates: InviteInput['candidates'] = [
    { server: { id: 'a' }, channel: { id: 'ca', permissions: allowed } },
    { server: { id: 'b' }, channel: { id: 'cb', permissions: denied } },
    { server: { id: 'c' }, channel: null },
    { server: { id: 'd' }, channel: { id: 'cd', permissions: allowed } },
  ];

  it('only where I can create invites and they are not already in, in the same order', () => {
    expect(
      serversToInvite({
        candidates,
        userId: 'ana',
        myId: 'yo',
        isMember: (id) => id === 'd',
      }),
    ).toEqual([
      { server: { id: 'a' }, channelId: 'ca' } satisfies ReturnType<
        typeof serversToInvite<{ readonly id: string }>
      >[number],
    ]);
  });

  it('oneself, or without knowing who I am, none', () => {
    expect(
      serversToInvite({
        candidates,
        userId: 'yo',
        myId: 'yo',
        isMember: () => false,
      }),
    ).toEqual([]);
    expect(
      serversToInvite({
        candidates,
        userId: 'ana',
        myId: undefined,
        isMember: () => false,
      }),
    ).toEqual([]);
  });
});

describe('entradasDeCanal: a voice channel status', () => {
  const noManage = { permissions: permissions(Permission.SEND_MESSAGES) };
  const speak = permissions(Permission.VIEW_CHANNEL, Permission.CONNECT, Permission.SPEAK);
  const voice = { type: 'voice' as const, permissions: speak };
  const inside: ChannelVoice = { inside: { mute: false }, occupants: 2 };

  it('inside and able to speak: set it, or change it if it already has one', () => {
    expect(
      channelMenuEntries({ server: noManage, channel: voice, unread: false, voice: inside }).status,
    ).toBe('set');
    expect(
      channelMenuEntries({
        server: noManage,
        channel: { ...voice, voiceStatus: 'Ranked' },
        unread: false,
        voice: inside,
      }).status,
    ).toBe('change');
  });

  it('from outside, muted or without SPEAK, nothing', () => {
    const outside: ChannelVoice = { inside: null, occupants: 2 };
    expect(
      channelMenuEntries({ server: noManage, channel: voice, unread: false, voice: outside })
        .status,
    ).toBeNull();
    expect(
      channelMenuEntries({
        server: noManage,
        channel: voice,
        unread: false,
        voice: { inside: { mute: true }, occupants: 1 },
      }).status,
    ).toBeNull();
    expect(
      channelMenuEntries({
        server: noManage,
        channel: {
          type: 'voice',
          permissions: permissions(Permission.VIEW_CHANNEL, Permission.CONNECT),
        },
        unread: false,
        voice: inside,
      }).status,
    ).toBeNull();
  });

  it('with MANAGE_CHANNELS on the channel, from outside; in an empty one, only to remove it', () => {
    const manages = {
      type: 'voice' as const,
      permissions: permissions(Permission.MANAGE_CHANNELS),
    };
    const outside = (occupied: number): ChannelVoice => ({ inside: null, occupants: occupied });
    expect(
      channelMenuEntries({ server: noManage, channel: manages, unread: false, voice: outside(1) })
        .status,
    ).toBe('set');
    expect(
      channelMenuEntries({ server: noManage, channel: manages, unread: false, voice: outside(0) })
        .status,
    ).toBeNull();
    expect(
      channelMenuEntries({
        server: noManage,
        channel: { ...manages, voiceStatus: 'Se quedó' },
        unread: false,
        voice: outside(0),
      }).status,
    ).toBe('change');
  });

  it('a text channel has no status', () => {
    const text = { type: 'text' as const, permissions: permissions(Permission.MANAGE_CHANNELS) };
    expect(
      channelMenuEntries({ server: noManage, channel: text, unread: false, voice: inside }).status,
    ).toBeNull();
    expect(
      channelMenuEntries({ server: noManage, channel: voice, unread: false }).status,
    ).toBeNull();
  });
});

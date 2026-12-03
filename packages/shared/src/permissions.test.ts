import { describe, expect, it } from 'vitest';

import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  flattenInheritance,
  canActOn,
  isAbove,
  canManageRole,
  computePermissions,
  has,
  highestPosition,
  namesOf,
  type GuildContext,
  type MemberContext,
  type Overwrite,
  type Role,
} from './permissions.js';
import {
  canEditDashboard,
  canManageSharedDashboards,
  canViewStats,
  canViewDashboard,
} from './stats.js';

/**
 * Permissions are the one thing in this project where a bug isn't visible: it doesn't break
 * the screen, it just shows too much. That's why the seven steps of the algorithm are tested
 * here one by one, and not "that it works".
 */

const EVERYONE: Role = { id: 'everyone', permissions: 0n, position: 0 };

function guild(extra: Partial<GuildContext> = {}): GuildContext {
  return { type: 'server', ownerId: 'dueño', everyoneRole: EVERYONE, ...extra };
}

function member(userId: string, roles: Role[] = []): MemberContext {
  return { userId, roles };
}

function overwrites(entries: Record<string, Overwrite>): ReadonlyMap<string, Overwrite> {
  return new Map(Object.entries(entries));
}

const makeRole = (id: string, permissions: bigint, position = 1): Role => ({
  id,
  permissions,
  position,
});

describe('bitfield', () => {
  it('"all" includes every declared permission', () => {
    for (const bit of Object.values(Permission)) {
      expect(has(ALL_PERMISSIONS, bit)).toBe(true);
    }
  });

  it('each permission takes a different bit', () => {
    const bits = Object.values(Permission);
    expect(new Set(bits.map(String)).size).toBe(bits.length);
  });

  it('ADMINISTRATOR lives above 32 bits, where a normal number no longer reaches', () => {
    // If someone changed `bigint` for `number`, this would be the first thing to break.
    expect(Permission.ADMINISTRATOR).toBe(4611686018427387904n);
  });

  it('`has` requires all the requested bits, not some', () => {
    const both = Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES;
    expect(has(both, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(Permission.VIEW_CHANNEL, both)).toBe(false);
  });

  it('`namesOf` names what is inside', () => {
    expect(namesOf(Permission.KICK_MEMBERS | Permission.BAN_MEMBERS)).toEqual([
      'KICK_MEMBERS',
      'BAN_MEMBERS',
    ]);
  });
});

describe('the seven steps', () => {
  it('1· the owner can do everything, even if an overwrite denies it', () => {
    const perms = computePermissions({
      member: member('dueño'),
      guild: guild(),
      channel: {
        overwrites: overwrites({ dueño: { allow: 0n, deny: ALL_PERMISSIONS } }), // spanish-ok: test data
      },
    });

    expect(perms).toBe(ALL_PERMISSIONS);
  });

  it('2· without roles, @everyone ones are inherited', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) }),
    });

    expect(perms).toBe(Permission.VIEW_CHANNEL);
  });

  it('3· roles add up among themselves and with @everyone', () => {
    const perms = computePermissions({
      member: member('ana', [
        makeRole('a', Permission.SEND_MESSAGES),
        makeRole('b', Permission.ATTACH_FILES),
      ]),
      guild: guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) }),
    });

    expect(perms).toBe(
      Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES | Permission.ATTACH_FILES,
    );
  });

  it('4· ADMINISTRATOR grants everything and does **not** look at overwrites', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
      guild: guild(),
      channel: {
        overwrites: overwrites({ ana: { allow: 0n, deny: ALL_PERMISSIONS } }),
      },
    });

    expect(perms).toBe(ALL_PERMISSIONS);
  });

  it('5· the @everyone overwrite applies deny first and then allow', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({
        everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES, 0),
      }),
      channel: {
        overwrites: overwrites({
          everyone: { allow: Permission.ATTACH_FILES, deny: Permission.SEND_MESSAGES },
        }),
      },
    });

    expect(has(perms, Permission.SEND_MESSAGES)).toBe(false);
    expect(has(perms, Permission.ATTACH_FILES)).toBe(true);
  });

  it('6· role overwrites are accumulated and applied in one block', () => {
    // The case that gives away doing it one by one: one role denies what the other grants.
    // Accumulating, the allow always wins. One by one, the last one looked at wins, and
    // that depends on the order the roles come from the database.
    const roles = [makeRole('a', 0n, 1), makeRole('b', 0n, 2)];

    const channel = {
      overwrites: overwrites({
        a: { allow: 0n, deny: Permission.SEND_MESSAGES },
        b: { allow: Permission.SEND_MESSAGES, deny: 0n },
      }),
    };

    const base = guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) });

    const oneOrder = computePermissions({
      member: member('ana', roles),
      guild: base,
      channel,
    });
    const otherOrder = computePermissions({
      member: member('ana', [...roles].reverse()),
      guild: base,
      channel,
    });

    expect(has(oneOrder, Permission.SEND_MESSAGES)).toBe(true);
    expect(oneOrder).toBe(otherOrder);
  });

  it('7· the member overwrite has the last word over the role ones', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('a', Permission.SEND_MESSAGES)]),
      guild: guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) }),
      channel: {
        overwrites: overwrites({
          a: { allow: Permission.SEND_MESSAGES, deny: 0n },
          ana: { allow: 0n, deny: Permission.SEND_MESSAGES },
        }),
      },
    });

    expect(has(perms, Permission.SEND_MESSAGES)).toBe(false);
  });

  it('without a channel, overwrites do not come into play', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', Permission.SEND_MESSAGES, 0) }),
    });

    expect(has(perms, Permission.SEND_MESSAGES)).toBe(true);
  });
});

describe('without VIEW_CHANNEL nothing is left', () => {
  it('removing channel view takes the rest of the permissions with it', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({
        everyoneRole: makeRole(
          'everyone',
          Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES | Permission.CONNECT,
          0,
        ),
      }),
      channel: {
        overwrites: overwrites({ everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL } }),
      },
    });

    // Neither writing nor connecting: if you don't see it, it doesn't exist for you.
    expect(perms).toBe(0n);
  });

  it('but the owner and administrators still see everything', () => {
    const channel = {
      overwrites: overwrites({ everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL } }),
    };

    expect(computePermissions({ member: member('dueño'), guild: guild(), channel })).toBe(
      ALL_PERMISSIONS,
    );

    expect(
      computePermissions({
        member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
        guild: guild(),
        channel,
      }),
    ).toBe(ALL_PERMISSIONS);
  });
});

describe('DMs and groups', () => {
  const dm = guild({ type: 'dm', ownerId: null });

  it('in a DM you can talk, but not administer or kick anyone', () => {
    const perms = computePermissions({ member: member('ana'), guild: dm });

    expect(has(perms, Permission.SEND_MESSAGES)).toBe(true);
    expect(has(perms, Permission.SCREEN_SHARE)).toBe(true);
    expect(has(perms, Permission.KICK_MEMBERS)).toBe(false);
    expect(has(perms, Permission.MANAGE_GUILD)).toBe(false);
    expect(has(perms, Permission.ADMINISTRATOR)).toBe(false);
  });

  it('whoever is blocked loses writing, calling, pinning and reacting, and only that', () => {
    const blocked = computePermissions({ member: member('ana'), guild: dm, blocked: true });

    expect(has(blocked, Permission.SEND_MESSAGES)).toBe(false);
    expect(has(blocked, Permission.CONNECT)).toBe(false);
    // Pinning leaves a notice in the conversation: it's another way of writing to them.
    expect(has(blocked, Permission.PIN_MESSAGES)).toBe(false);
    // A reaction reaches the other too (0.0.22): before, it was the way left to bother them.
    expect(has(blocked, Permission.ADD_REACTIONS)).toBe(false);
    expect(has(blocked, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(blocked, Permission.ATTACH_FILES)).toBe(true);
  });

  it('in a group, only the owner renames and kicks', () => {
    const group = guild({ type: 'group', ownerId: 'ana' });

    const ownerPerms = computePermissions({ member: member('ana'), guild: group });
    const other = computePermissions({ member: member('luis'), guild: group });

    expect(has(ownerPerms, Permission.MANAGE_GUILD)).toBe(true);
    expect(has(ownerPerms, Permission.KICK_MEMBERS)).toBe(true);
    expect(has(other, Permission.MANAGE_GUILD)).toBe(false);
    expect(has(other, Permission.KICK_MEMBERS)).toBe(false);
    expect(has(other, Permission.CREATE_INVITE)).toBe(true);
  });

  it('a channel overwrites do nothing in a DM', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: dm,
      channel: { overwrites: overwrites({ ana: { allow: 0n, deny: ALL_PERMISSIONS } }) },
    });

    expect(has(perms, Permission.SEND_MESSAGES)).toBe(true);
  });
});

describe('hierarchy', () => {
  const base = guild({ everyoneRole: makeRole('everyone', 0n, 0) });

  it('the owner is above any role', () => {
    expect(highestPosition(member('dueño'), base)).toBe(Number.POSITIVE_INFINITY);
  });

  it('without roles you are at the bottom', () => {
    expect(highestPosition(member('ana'), base)).toBe(0);
  });

  it('the highest role counts, not the last one', () => {
    const ana = member('ana', [makeRole('a', 0n, 5), makeRole('b', 0n, 2)]);
    expect(highestPosition(ana, base)).toBe(5);
  });

  it('you can kick whoever is below', () => {
    const ana = member('ana', [makeRole('mod', Permission.KICK_MEMBERS, 5)]);
    const luis = member('luis', [makeRole('novato', 0n, 1)]);

    expect(canActOn(ana, luis, base, Permission.KICK_MEMBERS)).toBe(true);
  });

  it('not whoever ties in position: two with the same role would kick each other', () => {
    const sameRole = makeRole('mod', Permission.KICK_MEMBERS, 5);
    const ana = member('ana', [sameRole]);
    const luis = member('luis', [sameRole]);

    expect(canActOn(ana, luis, base, Permission.KICK_MEMBERS)).toBe(false);
  });

  it('not without the permission, however high you are', () => {
    const ana = member('ana', [makeRole('alto', 0n, 9)]);
    const luis = member('luis', [makeRole('bajo', 0n, 1)]);

    expect(canActOn(ana, luis, base, Permission.KICK_MEMBERS)).toBe(false);
  });

  it('never the owner, even if whoever tries is an administrator', () => {
    const ana = member('ana', [makeRole('admin', Permission.ADMINISTRATOR, 9)]);

    expect(canActOn(ana, member('dueño'), base, Permission.BAN_MEMBERS)).toBe(false);
  });

  it('the hierarchy alone (estaPorEncima) ignores permissions, but not the owner and oneself', () => {
    const ana = member('ana', [makeRole('alto', 0n, 9)]);
    const luis = member('luis', [makeRole('bajo', 0n, 1)]);

    expect(isAbove(ana, luis, base)).toBe(true);
    expect(isAbove(luis, ana, base)).toBe(false);
    expect(isAbove(ana, ana, base)).toBe(false);
    expect(isAbove(ana, member('dueño'), base)).toBe(false);
    expect(isAbove(member('dueño'), ana, base)).toBe(true);
  });

  it('never oneself', () => {
    const ana = member('ana', [makeRole('mod', Permission.KICK_MEMBERS, 5)]);

    expect(canActOn(ana, ana, base, Permission.KICK_MEMBERS)).toBe(false);
  });

  it('the owner can act on everyone else', () => {
    expect(canActOn(member('dueño'), member('ana'), base, Permission.BAN_MEMBERS)).toBe(true);
  });
});

describe('role management', () => {
  const base = guild({ everyoneRole: makeRole('everyone', 0n, 0) });

  it('with MANAGE_ROLES you touch the ones below', () => {
    const ana = member('ana', [makeRole('mod', Permission.MANAGE_ROLES, 5)]);

    expect(canManageRole(ana, base, makeRole('novato', 0n, 3))).toBe(true);
  });

  it('but not your own: otherwise you would promote yourself to owner in two clicks', () => {
    const own = makeRole('mod', Permission.MANAGE_ROLES, 5);
    const ana = member('ana', [own]);

    expect(canManageRole(ana, base, own)).toBe(false);
  });

  it('nor the ones above', () => {
    const ana = member('ana', [makeRole('mod', Permission.MANAGE_ROLES, 5)]);

    expect(canManageRole(ana, base, makeRole('jefe', 0n, 8))).toBe(false);
  });

  it('the owner touches all of them', () => {
    expect(canManageRole(member('dueño'), base, makeRole('jefe', 0n, 99))).toBe(true);
  });

  it('without the permission, none', () => {
    const ana = member('ana', [makeRole('alto', 0n, 9)]);

    expect(canManageRole(ana, base, makeRole('bajo', 0n, 1))).toBe(false);
  });
});

describe('pinning messages (PIN_MESSAGES)', () => {
  const VIEW = Permission.VIEW_CHANNEL;
  const pins = (perms: bigint): boolean => has(perms, Permission.PIN_MESSAGES);

  it('in a DM and in a group anyone inside can pin', () => {
    const dm = guild({ type: 'dm', ownerId: null });
    const group = guild({ type: 'group', ownerId: 'ana' });

    expect(pins(computePermissions({ member: member('ana'), guild: dm }))).toBe(true);
    expect(pins(computePermissions({ member: member('ana'), guild: group }))).toBe(true);
    // No need to be the group owner.
    expect(pins(computePermissions({ member: member('luis'), guild: group }))).toBe(true);
  });

  it('in a server it is not a default: @everyone does not pin', () => {
    expect(pins(DEFAULT_EVERYONE_PERMISSIONS)).toBe(false);

    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0) }),
      channel: { overwrites: overwrites({}) },
    });
    expect(pins(perms)).toBe(false);
  });

  it('a role with PIN_MESSAGES pins, even if it cannot delete other people messages', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('fijadora', Permission.PIN_MESSAGES)]),
      guild: guild({ everyoneRole: makeRole('everyone', VIEW, 0) }),
      channel: { overwrites: overwrites({}) },
    });

    expect(pins(perms)).toBe(true);
    expect(has(perms, Permission.MANAGE_MESSAGES)).toBe(false);
  });

  it('MANAGE_MESSAGES is no longer enough to pin: they are two permissions', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('mod', Permission.MANAGE_MESSAGES)]),
      guild: guild({ everyoneRole: makeRole('everyone', VIEW, 0) }),
      channel: { overwrites: overwrites({}) },
    });

    expect(pins(perms)).toBe(false);
  });

  it('a channel overwrite removes or grants it only in that channel', () => {
    const pinner = makeRole('fijadora', Permission.PIN_MESSAGES);
    const base = guild({ everyoneRole: makeRole('everyone', VIEW, 0) });

    const removed = computePermissions({
      member: member('ana', [pinner]),
      guild: base,
      channel: {
        overwrites: overwrites({ fijadora: { allow: 0n, deny: Permission.PIN_MESSAGES } }),
      },
    });
    const given = computePermissions({
      member: member('luis'),
      guild: base,
      channel: { overwrites: overwrites({ luis: { allow: Permission.PIN_MESSAGES, deny: 0n } }) },
    });

    expect(pins(removed)).toBe(false);
    expect(pins(given)).toBe(true);
  });

  it('without seeing the channel nothing is pinned in it', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('fijadora', Permission.PIN_MESSAGES | VIEW)]),
      guild: guild(),
      channel: { overwrites: overwrites({ fijadora: { allow: 0n, deny: VIEW } }) },
    });

    expect(pins(perms)).toBe(false);
  });

  it('the owner and ADMINISTRATOR pin everywhere', () => {
    const closed = {
      overwrites: overwrites({ everyone: { allow: 0n, deny: ALL_PERMISSIONS } }),
    };

    expect(
      pins(computePermissions({ member: member('dueño'), guild: guild(), channel: closed })),
    ).toBe(true);
    expect(
      pins(
        computePermissions({
          member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
          guild: guild(),
          channel: closed,
        }),
      ),
    ).toBe(true);
  });
});

describe('managing emojis (MANAGE_GUILD_EXPRESSIONS)', () => {
  const manages = (perms: bigint): boolean => has(perms, Permission.MANAGE_GUILD_EXPRESSIONS);

  it('lives in bit 29, in the management group, without clashing with any other', () => {
    expect(Permission.MANAGE_GUILD_EXPRESSIONS).toBe(1n << 29n);
    const others = Object.entries(Permission).filter(([n]) => n !== 'MANAGE_GUILD_EXPRESSIONS');
    for (const [, bit] of others) expect(bit & Permission.MANAGE_GUILD_EXPRESSIONS).toBe(0n);
  });

  it('it is not a default: @everyone does not manage emojis', () => {
    expect(manages(DEFAULT_EVERYONE_PERMISSIONS)).toBe(false);
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0) }),
    });
    expect(manages(perms)).toBe(false);
  });

  it('a role with the permission manages, even if it does not manage the server', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('emojis', Permission.MANAGE_GUILD_EXPRESSIONS)]),
      guild: guild(),
    });
    expect(manages(perms)).toBe(true);
    expect(has(perms, Permission.MANAGE_GUILD)).toBe(false);
  });

  it('MANAGE_GUILD alone is not enough: they are two permissions', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('gestor', Permission.MANAGE_GUILD)]),
      guild: guild(),
    });
    expect(manages(perms)).toBe(false);
  });

  it('the owner and ADMINISTRATOR always have it', () => {
    expect(manages(computePermissions({ member: member('dueño'), guild: guild() }))).toBe(true);
    expect(
      manages(
        computePermissions({
          member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
          guild: guild(),
        }),
      ),
    ).toBe(true);
  });

  it('in a DM or a group it does not exist: there are no emojis to manage', () => {
    const dm = guild({ type: 'dm', ownerId: null });
    const group = guild({ type: 'group', ownerId: 'ana' });
    expect(manages(computePermissions({ member: member('ana'), guild: dm }))).toBe(false);
    expect(manages(computePermissions({ member: member('ana'), guild: group }))).toBe(false);
  });
});

describe('seeing the stats (VIEW_GUILD_INSIGHTS)', () => {
  const sees = (perms: bigint): boolean => canViewStats(perms);
  const managesShared = (perms: bigint): boolean => canManageSharedDashboards(perms);

  it('lives in bit 19, Discord one, without clashing with any other', () => {
    expect(Permission.VIEW_GUILD_INSIGHTS).toBe(1n << 19n);
    const others = Object.entries(Permission).filter(([n]) => n !== 'VIEW_GUILD_INSIGHTS');
    for (const [, bit] of others) expect(bit & Permission.VIEW_GUILD_INSIGHTS).toBe(0n);
    expect(has(ALL_PERMISSIONS, Permission.VIEW_GUILD_INSIGHTS)).toBe(true);
  });

  it('it is not a default: @everyone does not see the stats', () => {
    expect(sees(DEFAULT_EVERYONE_PERMISSIONS)).toBe(false);
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0) }),
    });
    expect(sees(perms)).toBe(false);
  });

  it('a role with the permission sees them and makes its own dashboards, but does not touch the shared ones', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('analista', Permission.VIEW_GUILD_INSIGHTS)]),
      guild: guild(),
    });
    expect(sees(perms)).toBe(true);
    expect(managesShared(perms)).toBe(false);
    expect(canEditDashboard(perms, { ownerId: 'ana' }, 'ana')).toBe(true);
    expect(canEditDashboard(perms, { ownerId: null }, 'ana')).toBe(false);
  });

  it('MANAGE_GUILD alone is not enough to see: they are two permissions', () => {
    const perms = computePermissions({
      member: member('ana', [makeRole('gestor', Permission.MANAGE_GUILD)]),
      guild: guild(),
    });
    expect(sees(perms)).toBe(false);
    expect(managesShared(perms)).toBe(false);
    expect(canViewDashboard(perms, { ownerId: null }, 'ana')).toBe(false);
  });

  it('with both, the shared ones are managed', () => {
    const perms = computePermissions({
      member: member('ana', [
        makeRole('ver', Permission.VIEW_GUILD_INSIGHTS),
        makeRole('gestor', Permission.MANAGE_GUILD, 2),
      ]),
      guild: guild(),
    });
    expect(managesShared(perms)).toBe(true);
    expect(canEditDashboard(perms, { ownerId: null }, 'ana')).toBe(true);
  });

  it('someone else personal dashboard is seen or touched by nobody, not even the server owner', () => {
    const ownerPerms = computePermissions({ member: member('dueño'), guild: guild() });
    expect(sees(ownerPerms)).toBe(true);
    expect(canViewDashboard(ownerPerms, { ownerId: 'ana' }, 'dueño')).toBe(false);
    expect(canEditDashboard(ownerPerms, { ownerId: 'ana' }, 'dueño')).toBe(false);
    expect(canViewDashboard(ownerPerms, { ownerId: 'dueño' }, 'dueño')).toBe(true);
  });

  it('whoever loses the permission also loses their personal dashboards', () => {
    expect(canViewDashboard(0n, { ownerId: 'ana' }, 'ana')).toBe(false);
    expect(canEditDashboard(Permission.MANAGE_GUILD, { ownerId: 'ana' }, 'ana')).toBe(false);
  });

  it('the owner and ADMINISTRATOR always have it, even if a channel denies it', () => {
    expect(sees(computePermissions({ member: member('dueño'), guild: guild() }))).toBe(true);
    const admin = computePermissions({
      member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
      guild: guild(),
      channel: {
        overwrites: overwrites({ ana: { allow: 0n, deny: Permission.VIEW_GUILD_INSIGHTS } }),
      },
    });
    expect(sees(admin)).toBe(true);
    expect(managesShared(admin)).toBe(true);
  });

  it('in a DM or a group it does not exist: there are no stats', () => {
    const dm = guild({ type: 'dm', ownerId: null });
    const group = guild({ type: 'group', ownerId: 'ana' });
    expect(sees(computePermissions({ member: member('ana'), guild: dm }))).toBe(false);
    expect(sees(computePermissions({ member: member('ana'), guild: group }))).toBe(false);
  });
});

describe('category inheritance', () => {
  const VIEW = Permission.VIEW_CHANNEL;
  const WRITE = Permission.SEND_MESSAGES;
  const base = guild({ everyoneRole: { ...EVERYONE, permissions: VIEW | WRITE } });
  const staff = makeRole('staff', 0n, 2);
  const closedCategory = overwrites({ everyone: { allow: 0n, deny: VIEW } });

  it('a channel without its own overwrites inside a closed category stays closed', () => {
    // The case that started it all: the category denies view to @everyone and the channel
    // inside is "by default". It used to be visible; now it inherits the closing.
    const perms = computePermissions({
      member: member('ana'),
      guild: base,
      channel: { overwrites: overwrites({}), parentOverwrites: closedCategory },
    });
    expect(perms).toBe(0n);
  });

  it('without a category, or with a category without overwrites, everything stays as before', () => {
    const suelto = computePermissions({
      member: member('ana'),
      guild: base,
      channel: { overwrites: overwrites({}) },
    });
    const conVacia = computePermissions({
      member: member('ana'),
      guild: base,
      channel: { overwrites: overwrites({}), parentOverwrites: overwrites({}) },
    });
    expect(suelto).toBe(VIEW | WRITE);
    expect(conVacia).toBe(VIEW | WRITE);
  });

  it('a role allow on the category opens its channels to that role, and only that one', () => {
    const category = overwrites({
      everyone: { allow: 0n, deny: VIEW },
      staff: { allow: VIEW, deny: 0n },
    });
    const channel = { overwrites: overwrites({}), parentOverwrites: category };

    const ana = computePermissions({ member: member('ana'), guild: base, channel });
    const bea = computePermissions({
      member: member('bea', [staff]),
      guild: base,
      channel,
    });
    expect(has(ana, VIEW)).toBe(false);
    expect(has(bea, VIEW)).toBe(true);
  });

  it('an @everyone overwrite on the channel wins over the category closing', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: base,
      channel: {
        overwrites: overwrites({ everyone: { allow: VIEW, deny: 0n } }),
        parentOverwrites: closedCategory,
      },
    });
    expect(perms).toBe(VIEW | WRITE);
  });

  it('the channel layer goes whole afterwards: its @everyone beats the category role', () => {
    // The category opens it to staff; the channel closes it to @everyone. It's what makes
    // inheritance predictable: "what you set on the channel wins", no exceptions.
    const perms = computePermissions({
      member: member('bea', [staff]),
      guild: base,
      channel: {
        overwrites: overwrites({ everyone: { allow: 0n, deny: VIEW } }),
        parentOverwrites: overwrites({ staff: { allow: VIEW, deny: 0n } }),
      },
    });
    expect(perms).toBe(0n);
  });

  it('the member overwrite on the category loses against a channel role', () => {
    const perms = computePermissions({
      member: member('ana', [staff]),
      guild: base,
      channel: {
        overwrites: overwrites({ staff: { allow: 0n, deny: WRITE } }),
        parentOverwrites: overwrites({
          ana: { allow: WRITE | Permission.ATTACH_FILES, deny: 0n },
        }),
      },
    });
    expect(perms).toBe(VIEW | Permission.ATTACH_FILES);
  });

  it('inside the category layer roles accumulate in one block, as always', () => {
    const other = makeRole('otro', 0n, 1);
    const category = overwrites({
      staff: { allow: 0n, deny: WRITE },
      otro: { allow: WRITE, deny: 0n },
    });

    for (const roles of [
      [staff, other],
      [other, staff],
    ]) {
      const perms = computePermissions({
        member: member('ana', roles),
        guild: base,
        channel: { overwrites: overwrites({}), parentOverwrites: category },
      });
      // The allow beats the deny within the same step, whatever the order of the roles.
      expect(perms).toBe(VIEW | WRITE);
    }
  });

  it('a channel overwrite touching other bits does not undo what is inherited', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: base,
      channel: {
        overwrites: overwrites({ everyone: { allow: Permission.ATTACH_FILES, deny: 0n } }),
        parentOverwrites: closedCategory,
      },
    });
    expect(perms).toBe(0n);
  });

  it('ADMINISTRATOR and the owner see the channels of a closed category', () => {
    const admin = makeRole('admin', Permission.ADMINISTRATOR, 5);
    const channel = {
      overwrites: overwrites({}),
      parentOverwrites: overwrites({ everyone: { allow: 0n, deny: ALL_PERMISSIONS } }),
    };

    expect(computePermissions({ member: member('ana', [admin]), guild: base, channel })).toBe(
      ALL_PERMISSIONS,
    );
    expect(computePermissions({ member: member('dueño'), guild: base, channel })).toBe(
      ALL_PERMISSIONS,
    );
  });

  describe('aplanarHerencia (when deleting the category)', () => {
    // A seeded generator: the tests always fail the same way or don't fail.
    function seededRandom(seed: number): () => number {
      let state = seed;
      return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
      };
    }

    // Three bits are enough to cover every combination of allow, deny and nothing.
    const BITS = [VIEW, WRITE, Permission.ATTACH_FILES];
    const TARGETS = ['everyone', 'r1', 'r2', 'ana'];
    const roles = [makeRole('r1', 0n), makeRole('r2', 0n)];

    function randomBits(random: () => number): bigint {
      return BITS.reduce((total, bit) => (random() < 0.3 ? total | bit : total), 0n);
    }

    function randomLayer(random: () => number): Map<string, Overwrite> {
      const layer = new Map<string, Overwrite>();
      for (const target of TARGETS) {
        if (random() < 0.5)
          layer.set(target, { allow: randomBits(random), deny: randomBits(random) });
      }
      return layer;
    }

    it('never gives anyone more than they had with the category (2000 random cases)', () => {
      const random = seededRandom(42);
      for (let i = 0; i < 2000; i++) {
        const category = randomLayer(random);
        const channel = randomLayer(random);
        const flat = flattenInheritance(category, channel);
        const g = guild({ everyoneRole: { ...EVERYONE, permissions: randomBits(random) } });

        for (const theirs of [[], [roles[0]], [roles[1]], roles] as Role[][]) {
          const who = member('ana', theirs);
          const before = computePermissions({
            member: who,
            guild: g,
            channel: { overwrites: channel, parentOverwrites: category },
          });
          const after = computePermissions({
            member: who,
            guild: g,
            channel: { overwrites: flat },
          });
          expect(after & ~before).toBe(0n);
        }
      }
    });

    it('if the channel had no overwrites of its own, the result is identical', () => {
      const random = seededRandom(7);
      for (let i = 0; i < 500; i++) {
        const category = randomLayer(random);
        const flat = flattenInheritance(category, new Map());
        const g = guild({ everyoneRole: { ...EVERYONE, permissions: randomBits(random) } });

        for (const theirs of [[], [roles[0]], roles] as Role[][]) {
          const who = member('ana', theirs);
          expect(computePermissions({ member: who, guild: g, channel: { overwrites: flat } })).toBe(
            computePermissions({
              member: who,
              guild: g,
              channel: { overwrites: new Map(), parentOverwrites: category },
            }),
          );
        }
      }
    });

    it('the typical case: a private category with a moderation channel inside', () => {
      const category = overwrites({
        everyone: { allow: 0n, deny: VIEW },
        staff: { allow: VIEW, deny: 0n },
      });
      const channel = overwrites({ mods: { allow: WRITE, deny: 0n } });

      expect(flattenInheritance(category, channel)).toEqual(
        new Map([
          ['everyone', { allow: 0n, deny: VIEW }],
          ['staff', { allow: VIEW, deny: 0n }],
          ['mods', { allow: WRITE, deny: 0n }],
        ]),
      );
    });
  });

  it('in a DM the category does nothing', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ type: 'dm', ownerId: null }),
      channel: { overwrites: overwrites({}), parentOverwrites: closedCategory },
    });
    expect(has(perms, VIEW)).toBe(true);
  });
});

describe('managing webhooks (MANAGE_WEBHOOKS, Klang 0.0.23)', () => {
  const MANAGE = Permission.MANAGE_WEBHOOKS;

  it('lives in bit 31, without clashing with any other', () => {
    expect(MANAGE).toBe(1n << 31n);
    const others = Object.entries(Permission).filter(([n]) => n !== 'MANAGE_WEBHOOKS');
    for (const [, bit] of others) expect(bit & MANAGE).toBe(0n);
    expect(has(ALL_PERMISSIONS, MANAGE)).toBe(true);
  });

  it('no default role brings it: @everyone does not manage webhooks', () => {
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, MANAGE)).toBe(false);
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0) }),
    });
    expect(has(perms, MANAGE)).toBe(false);
  });

  it('the owner and ADMINISTRATOR have it, even with a channel that denies it', () => {
    const deny = { overwrites: overwrites({ everyone: { allow: 0n, deny: MANAGE } }) };
    expect(
      has(
        computePermissions({
          member: member('owner'),
          guild: guild({ ownerId: 'owner' }),
          channel: deny,
        }),
        MANAGE,
      ),
    ).toBe(true);
    const admin = member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]);
    expect(has(computePermissions({ member: admin, guild: guild(), channel: deny }), MANAGE)).toBe(
      true,
    );
  });

  it('a channel overwrite gives it in that channel only', () => {
    const everyone = makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0);
    const ana = member('ana');
    const allowed = computePermissions({
      member: ana,
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({ ana: { allow: MANAGE, deny: 0n } }) },
    });
    const elsewhere = computePermissions({
      member: ana,
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({}) },
    });
    expect(has(allowed, MANAGE)).toBe(true);
    expect(has(elsewhere, MANAGE)).toBe(false);
  });

  it('a channel overwrite takes it away from a role that has it in the server', () => {
    const integrations = makeRole('integrations', Permission.VIEW_CHANNEL | MANAGE);
    const perms = computePermissions({
      member: member('ana', [integrations]),
      guild: guild(),
      channel: { overwrites: overwrites({ integrations: { allow: 0n, deny: MANAGE } }) },
    });
    expect(has(perms, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(perms, MANAGE)).toBe(false);
  });

  it('it is inherited from the category, and the channel wins', () => {
    // Without VIEW_CHANNEL nothing else counts: everyone sees, ana manages from the category.
    const sees = guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) });
    const ana = member('ana');
    const category = overwrites({ ana: { allow: MANAGE, deny: 0n } });
    const inherited = computePermissions({
      member: ana,
      guild: sees,
      channel: { overwrites: overwrites({}), parentOverwrites: category },
    });
    const overridden = computePermissions({
      member: ana,
      guild: sees,
      channel: {
        overwrites: overwrites({ ana: { allow: 0n, deny: MANAGE } }),
        parentOverwrites: category,
      },
    });
    expect(has(inherited, MANAGE)).toBe(true);
    expect(has(overridden, MANAGE)).toBe(false);
  });

  it('someone timed out loses it, like everything but seeing', () => {
    const perms = computePermissions({
      member: {
        userId: 'ana',
        roles: [makeRole('integrations', Permission.VIEW_CHANNEL | MANAGE)],
        timedOutUntil: Date.now() + 60_000,
      },
      guild: guild(),
    });
    expect(has(perms, MANAGE)).toBe(false);
  });

  it('nobody has it in a DM or a group: webhooks are only for servers', () => {
    const dm = computePermissions({ member: member('ana'), guild: guild({ type: 'dm' }) });
    const group = computePermissions({
      member: member('owner'),
      guild: guild({ type: 'group', ownerId: 'owner' }),
    });
    expect(has(dm, MANAGE)).toBe(false);
    expect(has(group, MANAGE)).toBe(false);
  });
});

describe('using commands (USE_APPLICATION_COMMANDS, Klang 0.0.26)', () => {
  const USE = Permission.USE_APPLICATION_COMMANDS;
  const SEND = Permission.SEND_MESSAGES;
  const VIEW = Permission.VIEW_CHANNEL;

  it('lives in bit 17, the gap of the messages group, without clashing with any other', () => {
    expect(USE).toBe(1n << 17n);
    const others = Object.entries(Permission).filter(
      ([name]) => name !== 'USE_APPLICATION_COMMANDS',
    );
    for (const [, bit] of others) expect(bit & USE).toBe(0n);
    expect(has(ALL_PERMISSIONS, USE)).toBe(true);
  });

  it('@everyone has it by default, so a new server can use its bots', () => {
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, USE)).toBe(true);
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0) }),
      channel: { overwrites: overwrites({}) },
    });
    expect(has(perms, USE)).toBe(true);
  });

  it('it is its own permission: writing without commands, and commands without writing', () => {
    const everyone = makeRole('everyone', VIEW | SEND | USE, 0);
    const noCommands = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({ everyone: { allow: 0n, deny: USE } }) },
    });
    expect(has(noCommands, SEND)).toBe(true);
    expect(has(noCommands, USE)).toBe(false);

    const readOnly = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({ everyone: { allow: 0n, deny: SEND } }) },
    });
    expect(has(readOnly, SEND)).toBe(false);
    expect(has(readOnly, USE)).toBe(true);
  });

  it('a role overwrite gives it back in one channel, and the category is inherited', () => {
    const everyone = makeRole('everyone', VIEW, 0);
    const bots = makeRole('bots', 0n);
    const inChannel = computePermissions({
      member: member('ana', [bots]),
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({ bots: { allow: USE, deny: 0n } }) },
    });
    expect(has(inChannel, USE)).toBe(true);
    const inherited = computePermissions({
      member: member('ana', [bots]),
      guild: guild({ everyoneRole: everyone }),
      channel: {
        overwrites: overwrites({}),
        parentOverwrites: overwrites({ bots: { allow: USE, deny: 0n } }),
      },
    });
    expect(has(inherited, USE)).toBe(true);
  });

  it('without seeing the channel there are no commands in it', () => {
    const perms = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: makeRole('everyone', VIEW | USE, 0) }),
      channel: { overwrites: overwrites({ everyone: { allow: 0n, deny: VIEW } }) },
    });
    expect(perms).toBe(0n);
  });

  it('someone timed out loses it, also in their own ticket', () => {
    const timedOut = {
      userId: 'ana',
      roles: [] as Role[],
      timedOutUntil: Date.now() + 60_000,
    };
    const everyone = makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0);
    const channel = computePermissions({
      member: timedOut,
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({}) },
    });
    const ticket = computePermissions({
      member: timedOut,
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({}), ticketOpenedBy: 'ana' },
    });
    expect(has(channel, USE)).toBe(false);
    expect(has(ticket, USE)).toBe(false);
  });

  it('in a thread it is the parent channel one', () => {
    const everyone = makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0);
    const open = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: everyone }),
      channel: { overwrites: overwrites({}), thread: { locked: true } },
    });
    expect(has(open, USE)).toBe(true);
    const closed = computePermissions({
      member: member('ana'),
      guild: guild({ everyoneRole: everyone }),
      channel: {
        overwrites: overwrites({ everyone: { allow: 0n, deny: USE } }),
        thread: { locked: false },
      },
    });
    expect(has(closed, USE)).toBe(false);
  });

  it('the owner and ADMINISTRATOR have it, even with a channel that denies it', () => {
    const denied = { overwrites: overwrites({ everyone: { allow: 0n, deny: USE } }) };
    const owner = computePermissions({ member: member('dueño'), guild: guild(), channel: denied }); // spanish-ok: test data
    const admin = computePermissions({
      member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
      guild: guild(),
      channel: denied,
    });
    expect(has(owner, USE)).toBe(true);
    expect(has(admin, USE)).toBe(true);
  });

  it('in the DM with a bot, yes; with the DM closed, no; in a group, never', () => {
    const dm = computePermissions({ member: member('ana'), guild: guild({ type: 'dm' }) });
    const closed = computePermissions({
      member: member('ana'),
      guild: guild({ type: 'dm' }),
      blocked: true,
    });
    const group = computePermissions({
      member: member('owner'),
      guild: guild({ type: 'group', ownerId: 'owner' }),
    });
    const groupMember = computePermissions({
      member: member('ana'),
      guild: guild({ type: 'group', ownerId: 'owner' }),
    });
    expect(has(dm, USE)).toBe(true);
    expect(has(closed, USE)).toBe(false);
    expect(has(group, USE)).toBe(false);
    expect(has(groupMember, USE)).toBe(false);
  });
});

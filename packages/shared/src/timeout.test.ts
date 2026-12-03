import { describe, expect, it } from 'vitest';

import {
  TIMEOUT_DURATIONS,
  MAX_TIMEOUT,
  SLOWMODE_OPTIONS,
  isTimedOutNow,
  timeoutMemberSchema,
  bypassesSlowmode,
  timeoutSecondsLeft,
} from './moderation.js';
import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  TIMED_OUT_PERMISSIONS,
  TIMED_OUT_OWN_TICKET_PERMISSIONS,
  Permission,
  computePermissions,
  isTimedOut,
  has,
  canTimeOut,
  permissionsValidUntil,
  type ChannelContext,
  type GuildContext,
  type MemberContext,
  type Overwrite,
  type Role,
} from './permissions.js';
import { TICKET_PERMISSIONS } from './tickets.js';

/**
 * Timeout (Discord's *timeout*) and slowmode: docs/04, timeouts, and docs/02. It's part
 * of the permission calculation, so it gets the same rigour: someone timed out who keeps a
 * permission is a timeout that doesn't time out.
 */

const NOW = Date.UTC(2026, 9, 12, 3, 0, 0);
const IN_AN_HOUR = NOW + 3_600_000;
const A_MINUTE_AGO = NOW - 60_000;

const EVERYONE: Role = { id: 'everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS, position: 0 };
const MODERATOR: Role = {
  id: 'moderador',
  permissions: Permission.MODERATE_MEMBERS | Permission.MANAGE_MESSAGES,
  position: 5,
};
const MEMBER: Role = { id: 'miembro', permissions: Permission.SEND_MESSAGES, position: 1 };
const BOSS: Role = { id: 'jefe', permissions: Permission.MODERATE_MEMBERS, position: 10 };
const ADMIN: Role = { id: 'admin', permissions: Permission.ADMINISTRATOR, position: 2 };

const server: GuildContext = { type: 'server', ownerId: 'dueño', everyoneRole: EVERYONE };

function person(
  userId: string,
  roles: Role[] = [],
  timedOutUntil: number | null = null,
): MemberContext {
  return { userId, roles, timedOutUntil };
}

const noOverwrites = { overwrites: new Map<string, Overwrite>() };

describe('the MODERATE_MEMBERS bit', () => {
  it('lives in 30, the next free one in the management group, without clashing with any other', () => {
    expect(Permission.MODERATE_MEMBERS).toBe(1n << 30n);
    const others = Object.entries(Permission).filter(([name]) => name !== 'MODERATE_MEMBERS');
    for (const [, bit] of others) expect(bit & Permission.MODERATE_MEMBERS).toBe(0n);
  });

  it('is not a default, and "all" includes it', () => {
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, Permission.MODERATE_MEMBERS)).toBe(false);
    expect(has(ALL_PERMISSIONS, Permission.MODERATE_MEMBERS)).toBe(true);
  });
});

describe('someone timed out only sees and reads', () => {
  it('in a channel they keep VIEW_CHANNEL and nothing else', () => {
    const someone = person('ana', [MEMBER], IN_AN_HOUR);
    const perms = computePermissions({
      member: someone,
      guild: server,
      channel: noOverwrites,
      now: NOW,
    });
    expect(perms).toBe(TIMED_OUT_PERMISSIONS);
    expect(TIMED_OUT_PERMISSIONS).toBe(Permission.VIEW_CHANNEL);
  });

  it('loses writing, reacting, voice, inviting and the nickname', () => {
    const perms = computePermissions({
      member: person('ana', [], IN_AN_HOUR),
      guild: server,
      channel: noOverwrites,
      now: NOW,
    });
    for (const removed of [
      Permission.SEND_MESSAGES,
      Permission.ADD_REACTIONS,
      Permission.ATTACH_FILES,
      Permission.CONNECT,
      Permission.SPEAK,
      Permission.VIDEO,
      Permission.SCREEN_SHARE,
      Permission.CREATE_INVITE,
      Permission.CHANGE_NICKNAME,
    ]) {
      expect(has(perms, removed)).toBe(false);
    }
  });

  it('also loses the management its roles give (except ADMINISTRATOR)', () => {
    const manager: Role = {
      id: 'gestor',
      permissions:
        Permission.MANAGE_MESSAGES |
        Permission.MANAGE_CHANNELS |
        Permission.KICK_MEMBERS |
        Permission.MODERATE_MEMBERS,
      position: 3,
    };
    const serverPerms = computePermissions({
      member: person('ana', [manager], IN_AN_HOUR),
      guild: server,
      now: NOW,
    });
    expect(serverPerms).toBe(Permission.VIEW_CHANNEL);
  });

  it('an overwrite that gives permissions on the channel does not give them back', () => {
    const opens = new Map<string, Overwrite>([
      ['ana', { allow: Permission.SEND_MESSAGES | Permission.CONNECT, deny: 0n }],
      ['everyone', { allow: Permission.ADD_REACTIONS, deny: 0n }],
    ]);
    const perms = computePermissions({
      member: person('ana', [], IN_AN_HOUR),
      guild: server,
      channel: { overwrites: opens, parentOverwrites: opens },
      now: NOW,
    });
    expect(perms).toBe(Permission.VIEW_CHANNEL);
  });

  it('a channel they do not see stays unseen: the timeout opens nothing', () => {
    const closed = new Map<string, Overwrite>([
      ['everyone', { allow: 0n, deny: Permission.VIEW_CHANNEL }],
    ]);
    const perms = computePermissions({
      member: person('ana', [], IN_AN_HOUR),
      guild: server,
      channel: { overwrites: closed },
      now: NOW,
    });
    expect(perms).toBe(0n);
  });

  it('the owner and ADMINISTRATOR are not affected', () => {
    for (const who of [person('dueño', [], IN_AN_HOUR), person('eva', [ADMIN], IN_AN_HOUR)]) {
      expect(
        computePermissions({
          member: who,
          guild: server,
          channel: noOverwrites,
          now: NOW,
        }),
      ).toBe(ALL_PERMISSIONS);
    }
  });

  it('in a DM or a group it does not exist', () => {
    const dmGuild: GuildContext = { type: 'dm', ownerId: null, everyoneRole: EVERYONE };
    const perms = computePermissions({
      member: person('ana', [], IN_AN_HOUR),
      guild: dmGuild,
      now: NOW,
    });
    expect(has(perms, Permission.SEND_MESSAGES)).toBe(true);
  });
});

describe('someone timed out in their own open ticket can write (to appeal)', () => {
  // A ticket channel as the API leaves it on opening (docs/02, tickets): @everyone doesn't
  // see it; whoever opens it and the support role see, write, attach and react.
  const SUPPORT: Role = { id: 'soporte', permissions: 0n, position: 3 };
  const inTicket: Overwrite = { allow: TIMED_OUT_OWN_TICKET_PERMISSIONS, deny: 0n };
  const ticketChannel = (
    people: readonly string[],
    openedBy: string | null,
    own: Record<string, Overwrite> = {},
  ): ChannelContext => ({
    overwrites: new Map<string, Overwrite>([
      [EVERYONE.id, { allow: 0n, deny: Permission.VIEW_CHANNEL }],
      [SUPPORT.id, inTicket],
      ...people.map((id): [string, Overwrite] => [id, inTicket]),
      ...Object.entries(own),
    ]),
    ticketOpenedBy: openedBy,
  });
  const permsOf = (member: MemberContext, channel: ReturnType<typeof ticketChannel>) =>
    computePermissions({ member, guild: server, channel, now: NOW });

  it('what they keep is what the ticket gives whoever opens it: view, write, attach and react', () => {
    expect(TIMED_OUT_OWN_TICKET_PERMISSIONS).toBe(TICKET_PERMISSIONS);
  });

  it('in their open ticket: sees, writes, attaches and reacts; nothing else', () => {
    const ana = person('ana', [MEMBER], IN_AN_HOUR);
    expect(permsOf(ana, ticketChannel(['ana'], 'ana'))).toBe(
      Permission.VIEW_CHANNEL |
        Permission.SEND_MESSAGES |
        Permission.ATTACH_FILES |
        Permission.ADD_REACTIONS,
    );
  });

  it('not even with a management role do they keep any management, nor mentioning everyone', () => {
    const manager: Role = {
      id: 'gestor',
      permissions:
        Permission.MANAGE_MESSAGES |
        Permission.MANAGE_CHANNELS |
        Permission.MENTION_EVERYONE |
        Permission.PIN_MESSAGES |
        Permission.MODERATE_MEMBERS,
      position: 4,
    };
    const perms = permsOf(person('ana', [manager], IN_AN_HOUR), ticketChannel(['ana'], 'ana'));
    expect(perms).toBe(TIMED_OUT_OWN_TICKET_PERMISSIONS);
  });

  it('gives nothing the channel would not give: an overwrite denying writing wins', () => {
    const channelCtx = ticketChannel([], 'ana', {
      ana: {
        allow: Permission.VIEW_CHANNEL | Permission.ADD_REACTIONS,
        deny: Permission.SEND_MESSAGES | Permission.ATTACH_FILES,
      },
    });
    expect(permsOf(person('ana', [], IN_AN_HOUR), channelCtx)).toBe(
      Permission.VIEW_CHANNEL | Permission.ADD_REACTIONS,
    );
    // And if the channel doesn't let them see it, nothing: the exception doesn't open what's closed.
    expect(permsOf(person('ana', [], IN_AN_HOUR), ticketChannel([], 'ana'))).toBe(0n);
  });

  it('their closed ticket: they no longer see it (closing removes the overwrite) and, if they did, they would only read', () => {
    const ana = person('ana', [], IN_AN_HOUR);
    // Closed: without their overwrite and without `ticketOpenedBy`.
    expect(permsOf(ana, ticketChannel([], null))).toBe(0n);
    // If they saw it some other way (a role that sees the channel), closed they only read.
    const withRole = person('ana', [SUPPORT], IN_AN_HOUR);
    expect(permsOf(withRole, ticketChannel([], null))).toBe(TIMED_OUT_PERMISSIONS);
  });

  it('in someone else ticket where they were added, only reads', () => {
    const ana = person('ana', [], IN_AN_HOUR);
    expect(permsOf(ana, ticketChannel(['luis', 'ana'], 'luis'))).toBe(TIMED_OUT_PERMISSIONS);
  });

  it('in a normal channel, and in the server, only reads', () => {
    const ana = person('ana', [MEMBER], IN_AN_HOUR);
    expect(
      computePermissions({ member: ana, guild: server, channel: noOverwrites, now: NOW }),
    ).toBe(TIMED_OUT_PERMISSIONS);
    // A channel that doesn't say whose ticket it is is a normal channel.
    expect(
      computePermissions({
        member: ana,
        guild: server,
        channel: { overwrites: new Map(), ticketOpenedBy: null },
        now: NOW,
      }),
    ).toBe(TIMED_OUT_PERMISSIONS);
    expect(computePermissions({ member: ana, guild: server, now: NOW })).toBe(
      TIMED_OUT_PERMISSIONS,
    );
  });

  it('staff and timed out: in someone else ticket only reads, even if their role sees it', () => {
    const bea = person('bea', [SUPPORT], IN_AN_HOUR);
    expect(permsOf(bea, ticketChannel(['luis'], 'luis'))).toBe(TIMED_OUT_PERMISSIONS);
    const managerBea = person('bea', [SUPPORT, { ...MODERATOR, position: 4 }], IN_AN_HOUR);
    expect(permsOf(managerBea, ticketChannel(['luis'], 'luis'))).toBe(TIMED_OUT_PERMISSIONS);
  });

  it('without a timeout, it being their ticket changes nothing; nor when it expires', () => {
    const free = person('ana', [MEMBER]);
    expect(permsOf(free, ticketChannel(['ana'], 'ana'))).toBe(
      permsOf(free, ticketChannel(['ana'], null)),
    );
    const expired = person('ana', [{ ...MODERATOR, position: 4 }], A_MINUTE_AGO);
    expect(has(permsOf(expired, ticketChannel(['ana'], 'ana')), Permission.MANAGE_MESSAGES)).toBe(
      true,
    );
  });
});

describe('expires on its own', () => {
  it('with the time in the past everything from before is back', () => {
    const before = computePermissions({
      member: person('ana', [MEMBER]),
      guild: server,
      channel: noOverwrites,
      now: NOW,
    });
    const expiredPerms = computePermissions({
      member: person('ana', [MEMBER], A_MINUTE_AGO),
      guild: server,
      channel: noOverwrites,
      now: NOW,
    });
    expect(expiredPerms).toBe(before);
    expect(has(expiredPerms, Permission.SEND_MESSAGES)).toBe(true);
  });

  it('right at the instant it ends they are no longer timed out', () => {
    expect(isTimedOut({ timedOutUntil: NOW }, NOW)).toBe(false);
    expect(isTimedOut({ timedOutUntil: NOW + 1 }, NOW)).toBe(true);
    expect(isTimedOut({ timedOutUntil: null }, NOW)).toBe(false);
    expect(isTimedOut({}, NOW)).toBe(false);
  });

  it('the caches know until when the calculation is valid', () => {
    expect(permissionsValidUntil({ timedOutUntil: IN_AN_HOUR }, NOW)).toBe(IN_AN_HOUR);
    expect(permissionsValidUntil({ timedOutUntil: A_MINUTE_AGO }, NOW)).toBeNull();
    expect(permissionsValidUntil({}, NOW)).toBeNull();
  });

  it('with the time as text, as it travels in the member object', () => {
    const until = new Date(IN_AN_HOUR).toISOString();
    expect(isTimedOutNow(until, NOW)).toBe(true);
    expect(isTimedOutNow(until, IN_AN_HOUR)).toBe(false);
    expect(isTimedOutNow(null, NOW)).toBe(false);
    expect(isTimedOutNow('no es una fecha', NOW)).toBe(false);
    expect(timeoutSecondsLeft(until, NOW)).toBe(3600);
    expect(timeoutSecondsLeft(until, IN_AN_HOUR - 1)).toBe(1);
    expect(timeoutSecondsLeft(until, IN_AN_HOUR + 5)).toBe(0);
  });
});

describe('who can time out (hierarchy)', () => {
  const moderator = person('mod', [MODERATOR]);

  it('with MODERATE_MEMBERS, whoever is below', () => {
    expect(canTimeOut(moderator, person('ana', [MEMBER]), server, NOW)).toBe(true);
    expect(canTimeOut(moderator, person('ana'), server, NOW)).toBe(true);
  });

  it('not whoever ties in position', () => {
    const otherModerator = person('mod2', [MODERATOR]);
    expect(canTimeOut(moderator, otherModerator, server, NOW)).toBe(false);
  });

  it('not whoever is above', () => {
    expect(canTimeOut(moderator, person('jefa', [BOSS]), server, NOW)).toBe(false);
  });

  it('never oneself', () => {
    expect(canTimeOut(moderator, moderator, server, NOW)).toBe(false);
  });

  it('never the owner, not even as an administrator', () => {
    const admin = person('eva', [{ ...ADMIN, position: 50 }]);
    expect(canTimeOut(admin, person('dueño'), server, NOW)).toBe(false);
    expect(canTimeOut(moderator, person('dueño'), server, NOW)).toBe(false);
  });

  it('never an administrator, even if below', () => {
    // ADMIN is at position 2, below the moderator (5): the hierarchy would allow it, but
    // timing them out wouldn't take anything from them.
    expect(canTimeOut(moderator, person('eva', [ADMIN]), server, NOW)).toBe(false);
    expect(canTimeOut(person('dueño'), person('eva', [ADMIN]), server, NOW)).toBe(false);
  });

  it('without the permission, no, however high you are', () => {
    const high = person('alto', [
      { id: 'alto', permissions: Permission.KICK_MEMBERS, position: 9 },
    ]);
    expect(canTimeOut(high, person('ana'), server, NOW)).toBe(false);
  });

  it('the owner times out anyone who is not an administrator', () => {
    expect(canTimeOut(person('dueño'), person('jefa', [BOSS]), server, NOW)).toBe(true);
  });

  it('an administrator times out without having the loose bit', () => {
    const admin = person('eva', [{ ...ADMIN, position: 50 }]);
    expect(canTimeOut(admin, person('jefa', [BOSS]), server, NOW)).toBe(true);
  });

  it('a timed-out moderator cannot time anyone out', () => {
    const timedOutMod = person('mod', [MODERATOR], IN_AN_HOUR);
    expect(canTimeOut(timedOutMod, person('ana'), server, NOW)).toBe(false);
    // And as soon as it expires, they can again.
    expect(canTimeOut(timedOutMod, person('ana'), server, IN_AN_HOUR + 1)).toBe(true);
  });

  it('in a DM or a group there is no timeout', () => {
    const group: GuildContext = { type: 'group', ownerId: 'dueño', everyoneRole: EVERYONE };
    expect(canTimeOut(person('dueño'), person('ana'), group, NOW)).toBe(false);
  });
});

describe('slowmode', () => {
  it('whoever manages the messages or the channel does not wait', () => {
    expect(bypassesSlowmode(Permission.MANAGE_MESSAGES)).toBe(true);
    expect(bypassesSlowmode(Permission.MANAGE_CHANNELS)).toBe(true);
    expect(bypassesSlowmode(ALL_PERMISSIONS)).toBe(true);
    expect(bypassesSlowmode(DEFAULT_EVERYONE_PERMISSIONS)).toBe(false);
    expect(bypassesSlowmode(Permission.MANAGE_GUILD | Permission.PIN_MESSAGES)).toBe(false);
  });

  it('offers the Discord values, from off to six hours', () => {
    expect(SLOWMODE_OPTIONS[0]).toBe(0);
    expect(SLOWMODE_OPTIONS.at(-1)).toBe(21_600);
    expect(SLOWMODE_OPTIONS).toHaveLength(14);
  });
});

describe('the timeout body', () => {
  it('accepts the interface durations and up to 28 days', () => {
    for (const seconds of TIMEOUT_DURATIONS) {
      expect(timeoutMemberSchema.safeParse({ seconds }).success).toBe(true);
    }
    expect(timeoutMemberSchema.safeParse({ seconds: MAX_TIMEOUT }).success).toBe(true);
  });

  it('rejects zero, negatives, decimals and more than 28 days', () => {
    for (const seconds of [0, -60, 1.5, MAX_TIMEOUT + 1]) {
      expect(timeoutMemberSchema.safeParse({ seconds }).success).toBe(false);
    }
  });

  it('the reason, 512 at most', () => {
    expect(timeoutMemberSchema.safeParse({ seconds: 60, reason: 'x'.repeat(512) }).success).toBe(
      true,
    );
    expect(timeoutMemberSchema.safeParse({ seconds: 60, reason: 'x'.repeat(513) }).success).toBe(
      false,
    );
  });
});

import { describe, expect, it } from 'vitest';

import {
  NICKNAME_MAX_LENGTH,
  updateNicknameSchema,
  nicknameLength,
  canChangeNickname,
} from './nicknames.js';
import {
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  type GuildContext,
  type MemberContext,
  type Role,
} from './permissions.js';

/**
 * Nicknames (docs/02, `guild_members.nickname`; docs/04, bits 26 and 27): who can change
 * whose, and what a valid nickname is. The rule is the same in the API and in the
 * interface, so a failure here is a button that lies or a route that lets too much through.
 */

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);

const EVERYONE: Role = { id: 'everyone', permissions: DEFAULT_EVERYONE_PERMISSIONS, position: 0 };
const NO_NICKNAME: Role = {
  id: 'everyone',
  permissions: DEFAULT_EVERYONE_PERMISSIONS & ~Permission.CHANGE_NICKNAME,
  position: 0,
};
const MODERATOR: Role = { id: 'moderador', permissions: Permission.MANAGE_NICKNAMES, position: 5 };
const OTHER_MODERATOR: Role = {
  id: 'otro-moderador',
  permissions: Permission.MANAGE_NICKNAMES,
  position: 5,
};
const BOSS: Role = { id: 'jefe', permissions: Permission.KICK_MEMBERS, position: 10 };
const MEMBER: Role = { id: 'miembro', permissions: Permission.SEND_MESSAGES, position: 1 };
const ADMIN: Role = { id: 'admin', permissions: Permission.ADMINISTRATOR, position: 3 };

const server: GuildContext = { type: 'server', ownerId: 'dueña', everyoneRole: EVERYONE };
const noSelfChange: GuildContext = { ...server, everyoneRole: NO_NICKNAME };

function person(userId: string, roles: Role[] = [], timedOutUntil: number | null = null) {
  return { userId, roles, timedOutUntil } satisfies MemberContext;
}

const can = (actor: MemberContext, target: MemberContext, guild: GuildContext = server): boolean =>
  canChangeNickname(actor, target, guild, NOW);

describe('your own nickname', () => {
  it('with CHANGE_NICKNAME, which comes by default', () => {
    const ana = person('ana');
    expect(can(ana, ana)).toBe(true);
  });

  it('without CHANGE_NICKNAME, no; MANAGE_NICKNAMES alone is not enough for your own', () => {
    const ana = person('ana');
    expect(can(ana, ana, noSelfChange)).toBe(false);
    const mod = person('mod', [MODERATOR]);
    expect(can(mod, mod, noSelfChange)).toBe(false);
  });

  it('the owner and an administrator, always', () => {
    const owner = person('dueña');
    expect(can(owner, owner, noSelfChange)).toBe(true);
    const admin = person('admin', [ADMIN]);
    expect(can(admin, admin, noSelfChange)).toBe(true);
  });

  it('someone timed out loses it, and gets it back when it ends', () => {
    expect(can(person('ana', [], NOW + 60_000), person('ana'))).toBe(false);
    expect(can(person('ana', [], NOW - 60_000), person('ana'))).toBe(true);
  });
});

describe("someone else's nickname", () => {
  it('with MANAGE_NICKNAMES and above them, yes', () => {
    expect(can(person('mod', [MODERATOR]), person('luis', [MEMBER]))).toBe(true);
    expect(can(person('mod', [MODERATOR]), person('luis'))).toBe(true);
  });

  it('at the same height or below, no: a tie is not enough', () => {
    expect(can(person('mod', [MODERATOR]), person('otro', [OTHER_MODERATOR]))).toBe(false);
    expect(can(person('mod', [MODERATOR]), person('jefe', [BOSS]))).toBe(false);
  });

  it('without MANAGE_NICKNAMES, no, even if above them', () => {
    expect(can(person('jefe', [BOSS]), person('luis', [MEMBER]))).toBe(false);
    // CHANGE_NICKNAME is only for your own.
    expect(can(person('ana'), person('luis'))).toBe(false);
  });

  it("only the owner changes the owner's", () => {
    const owner = person('dueña');
    expect(can(person('admin', [ADMIN, BOSS]), owner)).toBe(false);
    expect(can(person('mod', [MODERATOR]), owner)).toBe(false);
    expect(can(owner, owner)).toBe(true);
  });

  it("the owner changes anyone's; an administrator, those below them", () => {
    expect(can(person('dueña'), person('jefe', [BOSS]))).toBe(true);
    expect(can(person('admin', [ADMIN]), person('luis', [MEMBER]))).toBe(true);
    expect(can(person('admin', [ADMIN]), person('jefe', [BOSS]))).toBe(false);
  });

  it("a timed-out moderator changes nobody's", () => {
    expect(can(person('mod', [MODERATOR], NOW + 60_000), person('luis'))).toBe(false);
  });
});

describe('outside a server', () => {
  it('in a DM or a group there are no nicknames, not even your own', () => {
    for (const type of ['dm', 'group'] as const) {
      const guild: GuildContext = { type, ownerId: 'ana', everyoneRole: EVERYONE };
      expect(can(person('ana'), person('ana'), guild)).toBe(false);
      expect(can(person('ana'), person('luis'), guild)).toBe(false);
    }
  });
});

describe('updateNicknameSchema', () => {
  const parse = (nick: unknown) => updateNicknameSchema.safeParse({ nick });

  it('trims the ends and keeps the inner spaces', () => {
    expect(parse('  La  Jefa  ').data).toEqual({ nick: 'La  Jefa' });
  });

  it('empty, only spaces or null means removing it', () => {
    expect(parse('').data).toEqual({ nick: null });
    expect(parse('   ').data).toEqual({ nick: null });
    expect(parse(null).data).toEqual({ nick: null });
  });

  it('1 to 32, counting an emoji as one', () => {
    expect(parse('a').success).toBe(true);
    expect(parse('a'.repeat(NICKNAME_MAX_LENGTH)).success).toBe(true);
    expect(parse('a'.repeat(NICKNAME_MAX_LENGTH + 1)).success).toBe(false);
    const emojis = '🎮'.repeat(NICKNAME_MAX_LENGTH);
    expect(nicknameLength(emojis)).toBe(NICKNAME_MAX_LENGTH);
    expect(parse(emojis).success).toBe(true);
    expect(parse(`${emojis}a`).success).toBe(false);
  });

  it('one line: no line breaks, tabs, control characters or direction marks', () => {
    expect(parse('La\nJefa').success).toBe(false);
    expect(parse('La\tJefa').success).toBe(false);
    expect(parse('La\u0007Jefa').success).toBe(false);
    expect(parse('La‮Jefa').success).toBe(false);
    expect(parse('La⁦Jefa').success).toBe(false);
    // Composite emojis (with the zero-width joiner) are fine.
    expect(parse('👩‍💻 Ana').success).toBe(true);
  });

  it('something visible: only invisible characters is not a name', () => {
    expect(parse('​​').success).toBe(false);
    expect(parse('ㅤ⠀').success).toBe(false);
    expect(parse('ㅤAna').success).toBe(true);
  });

  it('it is closed, and the nickname is text or null', () => {
    expect(updateNicknameSchema.safeParse({ nick: 'Ana', roles: [] }).success).toBe(false);
    expect(updateNicknameSchema.safeParse({}).success).toBe(false);
    expect(parse(42).success).toBe(false);
  });
});

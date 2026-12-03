import { describe, expect, it } from 'vitest';

import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  type GuildContext,
  type MemberContext,
  type PermissionName,
} from './permissions.js';
import {
  PANEL_MODERATION_MASK,
  PANEL_DANGEROUS_MASK,
  ROLE_PANEL_MAX_OPTIONS,
  PANEL_MODERATION_PERMISSIONS,
  PANEL_DANGEROUS_PERMISSIONS,
  PANEL_SAFE_PERMISSIONS,
  pressChanges,
  createRolePanelSchema,
  grantsDangerousPermissions,
  updateRolePanelSchema,
  unavailableReason,
  canEditRolePanel,
  moderationCeiling,
  type PanelRole,
} from './role-panels.js';

type PressChanges = ReturnType<typeof pressChanges>;

const EVERYONE = { id: '1', permissions: DEFAULT_EVERYONE_PERMISSIONS, position: 0 };
const SERVER: GuildContext = { type: 'server', ownerId: '900', everyoneRole: EVERYONE };

/** `unavailableReason` in a server without moderating roles (unless another ceiling is given). */
type ReasonInput = Parameters<typeof unavailableReason>[0];
function reasonFor(input: Partial<ReasonInput>) {
  return unavailableReason({
    moderationCeiling: Number.POSITIVE_INFINITY,
    ...input,
  } as ReasonInput);
}

/** A normal panel role: nothing about management, at the given position. */
function makeRole(id: string, position: number, partial: Partial<PanelRole> = {}): PanelRole {
  return {
    id,
    permissions: Permission.VIEW_CHANNEL,
    position,
    isEveryone: false,
    channelAllows: 0n,
    ...partial,
  };
}

/** Someone with a management role at that height (with `MANAGE_ROLES` or whatever is given). */
function person(
  userId: string,
  position: number,
  permissions: bigint = Permission.MANAGE_ROLES,
  timedOutUntil: number | null = null,
): MemberContext {
  return {
    userId,
    roles: [{ id: `r${userId}`, permissions, position }],
    timedOutUntil,
  };
}

describe('the dangerous permissions', () => {
  it('each permission is in one list and only one: a new one forces a decision', () => {
    const all = Object.keys(Permission) as PermissionName[];
    for (const name of all) {
      const inDangerous = PANEL_DANGEROUS_PERMISSIONS.includes(name);
      const inSafe = PANEL_SAFE_PERMISSIONS.includes(name);
      expect(inDangerous !== inSafe, name).toBe(true);
    }
    expect(PANEL_DANGEROUS_PERMISSIONS.length + PANEL_SAFE_PERMISSIONS.length).toBe(all.length);
  });

  it('carries at least all the management and moderation the brief asks for', () => {
    const required: PermissionName[] = [
      'ADMINISTRATOR',
      'MANAGE_GUILD',
      'MANAGE_ROLES',
      'MANAGE_CHANNELS',
      'MANAGE_MESSAGES',
      'KICK_MEMBERS',
      'BAN_MEMBERS',
      'MODERATE_MEMBERS',
      'MANAGE_NICKNAMES',
      'MENTION_EVERYONE',
      'MANAGE_GUILD_EXPRESSIONS',
      'VIEW_AUDIT_LOG',
      'MUTE_MEMBERS',
      'DEAFEN_MEMBERS',
      'MOVE_MEMBERS',
    ];
    for (const name of required) {
      expect(grantsDangerousPermissions(Permission[name]), name).toBe(true);
    }
  });

  it('the default @everyone ones are not dangerous, and everything together is', () => {
    expect(grantsDangerousPermissions(DEFAULT_EVERYONE_PERMISSIONS)).toBe(false);
    expect(grantsDangerousPermissions(0n)).toBe(false);
    expect(grantsDangerousPermissions(ALL_PERMISSIONS)).toBe(true);
    // The mask is exactly what isn't safe.
    const safe = PANEL_SAFE_PERMISSIONS.reduce((m, n) => m | Permission[n], 0n);
    expect(PANEL_DANGEROUS_MASK | safe).toBe(ALL_PERMISSIONS);
    expect(PANEL_DANGEROUS_MASK & safe).toBe(0n);
  });
});

describe('whether a panel can give a role', () => {
  const ana = person('10', 5);

  it('a normal role below the responsible person: yes', () => {
    expect(reasonFor({ role: makeRole('20', 2), responsible: ana, guild: SERVER })).toBeNull();
  });

  it('a deleted role or @everyone: no', () => {
    expect(reasonFor({ role: undefined, responsible: ana, guild: SERVER })).toBe('role_deleted');
    expect(
      reasonFor({
        role: makeRole('1', 0, { isEveryone: true }),
        responsible: ana,
        guild: SERVER,
      }),
    ).toBe('everyone');
    // Even if the row doesn't mark it, the server's @everyone id isn't either.
    expect(reasonFor({ role: makeRole('1', 0), responsible: ana, guild: SERVER })).toBe('everyone');
  });

  it('a role with a dangerous permission, in the server or in a channel: no, not even for the owner', () => {
    const owner = person('900', 0, 0n);
    for (const name of PANEL_DANGEROUS_PERMISSIONS) {
      const inServer = makeRole('20', 1, {
        permissions: Permission.VIEW_CHANNEL | Permission[name],
      });
      const inChannel = makeRole('20', 1, { channelAllows: Permission[name] });
      expect(reasonFor({ role: inServer, responsible: owner, guild: SERVER }), name).toBe(
        'dangerous',
      );
      expect(reasonFor({ role: inChannel, responsible: owner, guild: SERVER }), name).toBe(
        'dangerous',
      );
    }
  });

  it('if the responsible person left, or lacks MANAGE_ROLES: no', () => {
    expect(reasonFor({ role: makeRole('20', 2), responsible: null, guild: SERVER })).toBe(
      'no_manager',
    );
    expect(
      reasonFor({
        role: makeRole('20', 2),
        responsible: person('10', 5, Permission.SEND_MESSAGES),
        guild: SERVER,
      }),
    ).toBe('manager_lacks_permission');
  });

  it('a role at the responsible person height or above: no (a tie is not enough)', () => {
    expect(reasonFor({ role: makeRole('20', 5), responsible: ana, guild: SERVER })).toBe(
      'above_manager',
    );
    expect(reasonFor({ role: makeRole('20', 7), responsible: ana, guild: SERVER })).toBe(
      'above_manager',
    );
  });

  it('the owner gives any role that is not dangerous; ADMINISTRATOR, only below', () => {
    const owner = person('900', 0, 0n);
    expect(reasonFor({ role: makeRole('20', 99), responsible: owner, guild: SERVER })).toBeNull();
    const admin = person('11', 3, Permission.ADMINISTRATOR);
    expect(reasonFor({ role: makeRole('20', 2), responsible: admin, guild: SERVER })).toBeNull();
    expect(reasonFor({ role: makeRole('20', 3), responsible: admin, guild: SERVER })).toBe(
      'above_manager',
    );
  });

  it('the responsible person is timed out: gives nothing while they are', () => {
    const now = 1_000_000;
    const timedOut = person('10', 5, Permission.MANAGE_ROLES, now + 60_000);
    expect(reasonFor({ role: makeRole('20', 2), responsible: timedOut, guild: SERVER, now })).toBe(
      'manager_lacks_permission',
    );
    // When it expires, they can again.
    expect(
      reasonFor({
        role: makeRole('20', 2),
        responsible: timedOut,
        guild: SERVER,
        now: now + 120_000,
      }),
    ).toBeNull();
  });

  it('outside a server there are no panels', () => {
    const group: GuildContext = { ...SERVER, type: 'group' };
    expect(reasonFor({ role: makeRole('20', 2), responsible: ana, guild: group })).toBe(
      'no_manager',
    );
  });
});

describe('below the moderating roles', () => {
  it('moderation ones are dangerous, and carry at least what the hierarchy requires', () => {
    for (const name of PANEL_MODERATION_PERMISSIONS) {
      expect(PANEL_DANGEROUS_PERMISSIONS.includes(name), name).toBe(true);
    }
    const required: PermissionName[] = [
      'KICK_MEMBERS',
      'BAN_MEMBERS',
      'MODERATE_MEMBERS',
      'MANAGE_ROLES',
      'MANAGE_NICKNAMES',
      'MANAGE_MESSAGES',
      'MUTE_MEMBERS',
      'DEAFEN_MEMBERS',
      'MOVE_MEMBERS',
    ];
    for (const name of required) {
      expect((PANEL_MODERATION_MASK & Permission[name]) !== 0n, name).toBe(true);
    }
  });

  it('the ceiling is the lowest moderating role, in the server or in a channel', () => {
    expect(moderationCeiling([makeRole('1', 0), makeRole('20', 3), makeRole('21', 5)])).toBe(
      Number.POSITIVE_INFINITY,
    );
    for (const name of PANEL_MODERATION_PERMISSIONS) {
      expect(
        moderationCeiling([
          makeRole('20', 2),
          makeRole('30', 6, { permissions: Permission[name] }),
          makeRole('31', 4, { channelAllows: Permission[name] }),
        ]),
        name,
      ).toBe(4);
    }
    // A role with something dangerous that isn't moderation (viewing the log) sets no ceiling.
    expect(moderationCeiling([makeRole('30', 6, { permissions: Permission.VIEW_AUDIT_LOG })])).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it('a role at the height of the lowest moderating one, or above, is not given; not even by the owner', () => {
    const owner = person('900', 0, 0n);
    const ana = person('10', 9);
    for (const responsible of [owner, ana]) {
      expect(
        reasonFor({
          role: makeRole('20', 3),
          responsible,
          guild: SERVER,
          moderationCeiling: 4,
        }),
      ).toBeNull();
      expect(
        reasonFor({
          role: makeRole('20', 4),
          responsible,
          guild: SERVER,
          moderationCeiling: 4,
        }),
      ).toBe('above_moderation');
      expect(
        reasonFor({
          role: makeRole('20', 7),
          responsible,
          guild: SERVER,
          moderationCeiling: 4,
        }),
      ).toBe('above_moderation');
    }
    // The dangerous part is said first: it's the first thing to fix.
    expect(
      reasonFor({
        role: makeRole('20', 7, { permissions: Permission.BAN_MEMBERS }),
        responsible: ana,
        guild: SERVER,
        moderationCeiling: 4,
      }),
    ).toBe('dangerous');
  });
});

describe('who touches an already published panel', () => {
  it('with MANAGE_ROLES and above all its roles', () => {
    const roles = [makeRole('20', 2), makeRole('21', 4)];
    expect(canEditRolePanel({ actor: person('10', 5), guild: SERVER, roles })).toBe(true);
    expect(canEditRolePanel({ actor: person('10', 4), guild: SERVER, roles })).toBe(false);
    expect(
      canEditRolePanel({
        actor: person('10', 9, Permission.SEND_MESSAGES),
        guild: SERVER,
        roles,
      }),
    ).toBe(false);
    expect(canEditRolePanel({ actor: person('900', 0, 0n), guild: SERVER, roles })).toBe(true);
  });
});

describe('what changes on pressing', () => {
  const options = ['a', 'b', 'c'];
  const allOptions = new Set(options);

  it('multiple: each button goes on its own', () => {
    expect(
      pressChanges({
        mode: 'multiple',
        options,
        available: allOptions,
        held: new Set(['b']),
        pressed: 'a',
      }),
    ).toEqual({ add: ['a'], remove: [] } satisfies PressChanges);
    expect(
      pressChanges({
        mode: 'multiple',
        options,
        available: allOptions,
        held: new Set(['a', 'b']),
        pressed: 'a',
      }),
    ).toEqual({ add: [], remove: ['a'] } satisfies PressChanges);
  });

  it('single: picking one removes the panel others you have, and not the outside ones', () => {
    expect(
      pressChanges({
        mode: 'single',
        options,
        available: allOptions,
        held: new Set(['a', 'c', 'otro']),
        pressed: 'b',
      }),
    ).toEqual({ add: ['b'], remove: ['a', 'c'] } satisfies PressChanges);
    // Pressing the one you already have removes it.
    expect(
      pressChanges({
        mode: 'single',
        options,
        available: allOptions,
        held: new Set(['b']),
        pressed: 'b',
      }),
    ).toEqual({ add: [], remove: ['b'] } satisfies PressChanges);
  });

  it('what the panel can no longer give is neither added nor removed', () => {
    const withoutC = new Set(['a', 'b']);
    expect(
      pressChanges({
        mode: 'single',
        options,
        available: withoutC,
        held: new Set(['c']),
        pressed: 'a',
      }),
    ).toEqual({ add: ['a'], remove: [] } satisfies PressChanges);
    expect(
      pressChanges({
        mode: 'multiple',
        options,
        available: withoutC,
        held: new Set(['c']),
        pressed: 'c',
      }),
    ).toEqual({ add: [], remove: [] } satisfies PressChanges);
    // A role that isn't in the panel, neither.
    expect(
      pressChanges({
        mode: 'multiple',
        options,
        available: new Set([...allOptions, 'x']),
        held: new Set(),
        pressed: 'x',
      }),
    ).toEqual({ add: [], remove: [] } satisfies PressChanges);
  });
});

describe('validating a panel', () => {
  const base = {
    channelId: '100',
    title: 'Plataforma',
    options: [{ roleId: '20' }, { roleId: '21', label: 'PlayStation', emoji: '🎮' }],
  };

  it('the minimum is valid, with "multiple" and no description by default', () => {
    const parsed = createRolePanelSchema.parse(base);
    expect(parsed.mode).toBe('multiple');
    expect(parsed.description).toBe('');
  });

  it('1 to 25 options, without repeating a role', () => {
    expect(createRolePanelSchema.safeParse({ ...base, options: [] }).success).toBe(false);
    const tooMany = Array.from({ length: ROLE_PANEL_MAX_OPTIONS + 1 }, (_, i) => ({
      roleId: String(100 + i),
    }));
    expect(createRolePanelSchema.safeParse({ ...base, options: tooMany }).success).toBe(false);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: tooMany.slice(0, ROLE_PANEL_MAX_OPTIONS),
      }).success,
    ).toBe(true);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: [{ roleId: '20' }, { roleId: '20' }],
      }).success,
    ).toBe(false);
  });

  it('a one-line title, a short label, a single emoji and no extra fields', () => {
    expect(createRolePanelSchema.safeParse({ ...base, title: '  ' }).success).toBe(false);
    expect(createRolePanelSchema.safeParse({ ...base, title: 'a\nb' }).success).toBe(false);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: [{ roleId: '20', label: 'x'.repeat(81) }],
      }).success,
    ).toBe(false);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: [{ roleId: '20', emoji: 'hola' }],
      }).success,
    ).toBe(false);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: [{ roleId: '20', emoji: 'pc:123456' }],
      }).success,
    ).toBe(true);
    expect(createRolePanelSchema.safeParse({ ...base, mode: 'todos' }).success).toBe(false);
    expect(createRolePanelSchema.safeParse({ ...base, permissions: '8' }).success).toBe(false);
    expect(
      createRolePanelSchema.safeParse({
        ...base,
        options: [{ roleId: '20', permissions: '8' }],
      }).success,
    ).toBe(false);
  });

  it('editing does not change the channel', () => {
    const { channelId: _channel, ...withoutChannel } = base;
    expect(updateRolePanelSchema.safeParse(withoutChannel).success).toBe(true);
    expect(updateRolePanelSchema.safeParse(base).success).toBe(false);
  });
});

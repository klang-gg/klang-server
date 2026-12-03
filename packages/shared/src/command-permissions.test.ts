import { describe, expect, it } from 'vitest';

import {
  canEditCommandPermissions,
  canUseCommand,
  type CommandPermissionEntry,
  type CommandUse,
} from './commands.js';
import { ALL_PERMISSIONS, Permission } from './permissions.js';

/**
 * Who can use a command in a channel (docs/04, "Comandos de apps"): `USE_APPLICATION_COMMANDS`,
 * the administrators, the channel's entries, the person's (command first, then the application)
 * and `default_member_permissions` last. Mandatory permission tests.
 */
const APP = '10';
const COMMAND = '11';
const OTHER_COMMAND = '12';
const GUILD = '20';
const EVERYONE = '21';
const MODS = '22';
const DJS = '23';
const CHANNEL = '30';
const OTHER_CHANNEL = '31';
const ANA = '40';

const MEMBER =
  Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES | Permission.USE_APPLICATION_COMMANDS;

function use(overrides: Partial<CommandUse> = {}): CommandUse {
  return {
    place: 'guild',
    applicationId: APP,
    commandId: COMMAND,
    defaultMemberPermissions: null,
    guildId: GUILD,
    everyoneRoleId: EVERYONE,
    channelId: CHANNEL,
    userId: ANA,
    roleIds: [],
    permissions: MEMBER,
    entries: [],
    ...overrides,
  };
}

function entry(
  commandId: string,
  targetType: CommandPermissionEntry['targetType'],
  targetId: string,
  allowed: boolean,
): CommandPermissionEntry {
  return { commandId, targetType, targetId, allowed };
}

describe('canUseCommand', () => {
  it('without entries nor requirement: anyone with USE_APPLICATION_COMMANDS', () => {
    expect(canUseCommand(use())).toBe(true);
    expect(canUseCommand(use({ permissions: MEMBER & ~Permission.USE_APPLICATION_COMMANDS }))).toBe(
      false,
    );
  });

  it('USE_APPLICATION_COMMANDS denied by an overwrite stops even an entry that allows', () => {
    expect(
      canUseCommand(
        use({
          permissions: Permission.VIEW_CHANNEL,
          entries: [entry(COMMAND, 'user', ANA, true), entry(COMMAND, 'channel', CHANNEL, true)],
        }),
      ),
    ).toBe(false);
  });

  it('default_member_permissions: every bit, "0" only administrators', () => {
    expect(canUseCommand(use({ defaultMemberPermissions: Permission.MANAGE_GUILD }))).toBe(false);
    expect(
      canUseCommand(
        use({
          defaultMemberPermissions: Permission.MANAGE_GUILD,
          permissions: MEMBER | Permission.MANAGE_GUILD,
        }),
      ),
    ).toBe(true);
    expect(canUseCommand(use({ defaultMemberPermissions: 0n }))).toBe(false);
  });

  it('administrators and the owner use everything, whatever the entries say', () => {
    const denyAll = [
      entry(COMMAND, 'channel', CHANNEL, false),
      entry(COMMAND, 'role', EVERYONE, false),
      entry(APP, 'user', ANA, false),
    ];
    expect(
      canUseCommand(
        use({
          permissions: MEMBER | Permission.ADMINISTRATOR,
          defaultMemberPermissions: 0n,
          entries: denyAll,
        }),
      ),
    ).toBe(true);
    expect(
      canUseCommand(
        use({ permissions: ALL_PERMISSIONS, defaultMemberPermissions: 0n, entries: denyAll }),
      ),
    ).toBe(true);
  });

  describe('the channel', () => {
    it('a channel denied stops it; another channel’s entry doesn’t count', () => {
      expect(canUseCommand(use({ entries: [entry(COMMAND, 'channel', CHANNEL, false)] }))).toBe(
        false,
      );
      expect(
        canUseCommand(use({ entries: [entry(COMMAND, 'channel', OTHER_CHANNEL, false)] })),
      ).toBe(true);
    });

    it('"every channel" (the server’s id) denied, and this channel allowed: the channel wins', () => {
      expect(canUseCommand(use({ entries: [entry(COMMAND, 'channel', GUILD, false)] }))).toBe(
        false,
      );
      expect(
        canUseCommand(
          use({
            entries: [
              entry(COMMAND, 'channel', GUILD, false),
              entry(COMMAND, 'channel', CHANNEL, true),
            ],
          }),
        ),
      ).toBe(true);
    });

    it('the command’s entry beats the application’s', () => {
      expect(
        canUseCommand(
          use({
            entries: [
              entry(APP, 'channel', CHANNEL, false),
              entry(COMMAND, 'channel', GUILD, true),
            ],
          }),
        ),
      ).toBe(true);
      expect(
        canUseCommand(
          use({
            entries: [
              entry(APP, 'channel', CHANNEL, true),
              entry(COMMAND, 'channel', CHANNEL, false),
            ],
          }),
        ),
      ).toBe(false);
    });

    it('the application’s applies to a command without its own', () => {
      expect(canUseCommand(use({ entries: [entry(APP, 'channel', GUILD, false)] }))).toBe(false);
      expect(
        canUseCommand(
          use({ commandId: OTHER_COMMAND, entries: [entry(APP, 'channel', CHANNEL, false)] }),
        ),
      ).toBe(false);
    });

    it('a channel allowed doesn’t skip the person’s requirement', () => {
      expect(
        canUseCommand(
          use({
            defaultMemberPermissions: Permission.MANAGE_GUILD,
            entries: [entry(COMMAND, 'channel', CHANNEL, true)],
          }),
        ),
      ).toBe(false);
    });
  });

  describe('the person', () => {
    it('a role allowed opens a "0" command; one allowed among denied ones is enough', () => {
      expect(
        canUseCommand(
          use({
            defaultMemberPermissions: 0n,
            roleIds: [MODS],
            entries: [entry(COMMAND, 'role', MODS, true)],
          }),
        ),
      ).toBe(true);
      expect(
        canUseCommand(
          use({
            roleIds: [MODS, DJS],
            entries: [entry(COMMAND, 'role', MODS, false), entry(COMMAND, 'role', DJS, true)],
          }),
        ),
      ).toBe(true);
    });

    it('a role denied stops it, also with no requirement; a role they don’t have doesn’t count', () => {
      expect(
        canUseCommand(use({ roleIds: [MODS], entries: [entry(COMMAND, 'role', MODS, false)] })),
      ).toBe(false);
      expect(canUseCommand(use({ entries: [entry(COMMAND, 'role', MODS, false)] }))).toBe(true);
    });

    it('their own entry beats their roles’; their roles beat @everyone', () => {
      expect(
        canUseCommand(
          use({
            roleIds: [MODS],
            entries: [entry(COMMAND, 'role', MODS, false), entry(COMMAND, 'user', ANA, true)],
          }),
        ),
      ).toBe(true);
      expect(
        canUseCommand(
          use({
            roleIds: [MODS],
            entries: [entry(COMMAND, 'role', EVERYONE, false), entry(COMMAND, 'role', MODS, true)],
          }),
        ),
      ).toBe(true);
      expect(
        canUseCommand(
          use({
            roleIds: [DJS],
            entries: [entry(COMMAND, 'role', EVERYONE, false), entry(COMMAND, 'role', MODS, true)],
          }),
        ),
      ).toBe(false);
    });

    it('@everyone allowed overrides default_member_permissions', () => {
      expect(
        canUseCommand(
          use({
            defaultMemberPermissions: Permission.MANAGE_GUILD,
            entries: [entry(COMMAND, 'role', EVERYONE, true)],
          }),
        ),
      ).toBe(true);
    });

    it('the command’s entries for the person beat the application’s, which apply otherwise', () => {
      expect(
        canUseCommand(
          use({
            roleIds: [MODS],
            entries: [entry(APP, 'role', MODS, false), entry(COMMAND, 'role', EVERYONE, true)],
          }),
        ),
      ).toBe(true);
      expect(
        canUseCommand(use({ roleIds: [MODS], entries: [entry(APP, 'role', MODS, false)] })),
      ).toBe(false);
      expect(
        canUseCommand(
          use({
            defaultMemberPermissions: 0n,
            roleIds: [MODS],
            entries: [entry(APP, 'role', MODS, true)],
          }),
        ),
      ).toBe(true);
    });

    it('another command’s entries are ignored', () => {
      expect(
        canUseCommand(
          use({ roleIds: [MODS], entries: [entry(OTHER_COMMAND, 'role', MODS, false)] }),
        ),
      ).toBe(true);
    });
  });

  it('in the DM with the bot: only USE_APPLICATION_COMMANDS (no requirement, no entries)', () => {
    expect(
      canUseCommand(
        use({
          place: 'bot_dm',
          defaultMemberPermissions: 0n,
          entries: [entry(COMMAND, 'user', ANA, false)],
        }),
      ),
    ).toBe(true);
    expect(canUseCommand(use({ place: 'bot_dm', permissions: Permission.VIEW_CHANNEL }))).toBe(
      false,
    );
  });
});

/**
 * Who may change who uses a command in Integrations (U8; docs/04, "Comandos de apps"):
 * `MANAGE_GUILD`, and meeting the command's own requirement, so nobody opens to their role a
 * command they couldn't use themselves.
 */
describe('canEditCommandPermissions', () => {
  const MANAGER = Permission.MANAGE_GUILD | Permission.VIEW_CHANNEL;

  it('needs MANAGE_GUILD', () => {
    expect(canEditCommandPermissions(MEMBER, [null])).toBe(false);
    expect(canEditCommandPermissions(MANAGER, [null])).toBe(true);
  });

  it('and every bit the command requires: no opening /ban without BAN_MEMBERS', () => {
    expect(canEditCommandPermissions(MANAGER, [Permission.BAN_MEMBERS])).toBe(false);
    expect(
      canEditCommandPermissions(MANAGER | Permission.BAN_MEMBERS, [Permission.BAN_MEMBERS]),
    ).toBe(true);
    expect(canEditCommandPermissions(MANAGER, [Permission.MANAGE_GUILD])).toBe(true);
  });

  it('"0" (only administrators): only an administrator or the owner', () => {
    expect(canEditCommandPermissions(MANAGER, [0n])).toBe(false);
    expect(canEditCommandPermissions(ALL_PERMISSIONS, [0n])).toBe(true);
    // An administrator meets any requirement, but Integrations still asks for MANAGE_GUILD (which
    // the resolution gives them: their permissions are all of them).
    expect(
      canEditCommandPermissions(MANAGER | Permission.ADMINISTRATOR, [0n, Permission.BAN_MEMBERS]),
    ).toBe(true);
  });

  it('the application entry: every one of its commands', () => {
    expect(canEditCommandPermissions(MANAGER, [null, Permission.MANAGE_GUILD])).toBe(true);
    expect(canEditCommandPermissions(MANAGER, [null, Permission.KICK_MEMBERS])).toBe(false);
    expect(canEditCommandPermissions(MANAGER, [])).toBe(true);
  });
});

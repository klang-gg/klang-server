import {
  DEFAULT_EVERYONE_PERMISSIONS,
  JOIN_PAUSE_FOREVER,
  Permission,
  type Overwrite,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { securityOf, serverViewFor, type ServerData, type MemberRecord } from './servers.js';

import type { schema } from './index.js';

type ChannelRow = typeof schema.channels.$inferSelect;
type RoleRow = typeof schema.roles.$inferSelect;

const GUILD = 1n;
const OWNER = 10n;
const ANA = 20n;
const EVERYONE = 100n;
const MODS = 101n;

function channel(id: bigint, name: string, extra: Partial<ChannelRow> = {}): ChannelRow {
  return {
    id,
    guildId: GUILD,
    type: 'text',
    name,
    topic: null,
    position: Number(id),
    parentId: null,
    rateLimitPerUser: 0,
    nsfw: false,
    bitrate: null,
    userLimit: null,
    lastMessageId: null,
    voiceStatus: null,
    createdAt: new Date(0),
    ownerId: null,
    locked: false,
    messageCount: null,
    ...extra,
  };
}

function role(
  id: bigint,
  permissions: bigint,
  position: number,
  extra: Partial<RoleRow> = {},
): RoleRow {
  return {
    id,
    guildId: GUILD,
    name: id === EVERYONE ? '@everyone' : `rol-${id.toString()}`,
    color: 0,
    permissions,
    position,
    hoist: false,
    mentionable: false,
    isEveryone: id === EVERYONE,
    applicationId: null,
    compatPermissions: null,
    createdAt: new Date(0),
    ...extra,
  };
}

function serverData(
  channels: ChannelRow[],
  overwrites: Record<string, Record<string, Overwrite>> = {},
  roles: RoleRow[] = [role(EVERYONE, DEFAULT_EVERYONE_PERMISSIONS, 0), role(MODS, 0n, 1)],
): ServerData {
  return {
    guild: {
      id: GUILD,
      type: 'server',
      name: 'Servidor',
      iconUrl: null,
      bannerUrl: null,
      ownerId: OWNER,
      systemChannelId: null,
      welcomeMessages: false,
      defaultMessageNotifications: 'all',
      tier: 0,
      tierExpiresAt: null,
      overtureBoosterId: null,
      overtureBoosterNumber: null,
      memberCount: 2,
      createdAt: new Date(0),
      discoverable: false,
      discoveryDescription: null,
      discoveryCategory: null,
      discoveryTags: [],
      discoveryHiddenAt: null,
      discoveryFeaturedAt: null,
      customInviteCode: null,
      customInviteUses: 0,
      ticketCounter: 0,
      verificationLevel: 'none',
      minAccountAgeSeconds: 0,
      raidAlerts: false,
      joinsPausedUntil: null,
      joinsPausedByAlert: false,
      joinsPausedByStaff: false,
    },
    channels,
    roles,
    emojis: [
      {
        id: 77n,
        guildId: GUILD,
        name: 'gato',
        animated: true,
        userId: OWNER,
        createdAt: new Date(0),
      },
    ],
    overwrites: new Map(
      Object.entries(overwrites).map(([channelId, byTarget]) => [
        channelId,
        new Map(Object.entries(byTarget)),
      ]),
    ),
  };
}

const noRoles: MemberRecord = { roleIds: [], nickname: null, joinedAt: new Date(0) };
const mod: MemberRecord = { roleIds: [MODS.toString()], nickname: null, joinedAt: new Date(0) };

const namesOf = (view: ReturnType<typeof serverViewFor>) => view?.channels.map((c) => c.name) ?? [];

const privateOverwrites = { [EVERYONE.toString()]: { allow: 0n, deny: Permission.VIEW_CHANNEL } };

describe('the server view', () => {
  it('a private channel does not exist for whoever does not see it', () => {
    const view = serverViewFor(
      serverData([channel(1n, 'general'), channel(2n, 'secreto')], { '2': privateOverwrites }),
      ANA,
      noRoles,
    );

    expect(namesOf(view)).toEqual(['general']);
  });

  it('a role overwrite opens the channel to whoever has the role', () => {
    const view = serverViewFor(
      serverData([channel(1n, 'general'), channel(2n, 'mods')], {
        '2': {
          ...privateOverwrites,
          [MODS.toString()]: { allow: Permission.VIEW_CHANNEL, deny: 0n },
        },
      }),
      ANA,
      mod,
    );

    expect(namesOf(view)).toEqual(['general', 'mods']);
  });

  it('the owner sees everything, overwrites included', () => {
    const view = serverViewFor(
      serverData([channel(1n, 'general'), channel(2n, 'secreto')], { '2': privateOverwrites }),
      OWNER,
      noRoles,
    );

    expect(namesOf(view)).toEqual(['general', 'secreto']);
  });

  it('a closed category is shown if something inside is visible', () => {
    // `abierto` is opened with its own overwrite, which wins over the category one.
    const view = serverViewFor(
      serverData(
        [
          channel(1n, 'cosas', { type: 'category' }),
          channel(2n, 'abierto', { parentId: 1n }),
          channel(3n, 'vacia', { type: 'category' }),
          channel(4n, 'cerrado', { parentId: 3n }),
        ],
        {
          '1': privateOverwrites,
          '2': { [EVERYONE.toString()]: { allow: Permission.VIEW_CHANNEL, deny: 0n } },
          '3': privateOverwrites,
        },
      ),
      ANA,
      noRoles,
    );

    expect(namesOf(view)).toEqual(['cosas', 'abierto']);
  });

  describe('category inheritance', () => {
    const withClosedCategory = (extra: Record<string, Record<string, Overwrite>> = {}) =>
      serverData(
        [
          channel(1n, 'general'),
          channel(2n, 'staff', { type: 'category' }),
          channel(3n, 'charla', { parentId: 2n }),
          channel(4n, 'voz', { parentId: 2n, type: 'voice' }),
        ],
        { '2': privateOverwrites, ...extra },
      );

    it('a "default" channel inside a closed category does not show', () => {
      const view = serverViewFor(withClosedCategory(), ANA, noRoles);
      expect(namesOf(view)).toEqual(['general']);
    });

    it('a role that opens the category sees its channels, inherited permissions included', () => {
      const view = serverViewFor(
        withClosedCategory({
          '2': {
            ...privateOverwrites,
            [MODS.toString()]: { allow: Permission.VIEW_CHANNEL, deny: Permission.SEND_MESSAGES },
          },
        }),
        ANA,
        mod,
      );

      expect(namesOf(view)).toEqual(['general', 'staff', 'charla', 'voz']);
      const chatPermissions = BigInt(
        view?.channels.find((c) => c.name === 'charla')?.permissions ?? '0',
      );
      expect(chatPermissions & Permission.SEND_MESSAGES).toBe(0n);
    });

    it('an overwrite on the channel opens it even if the category is closed', () => {
      const view = serverViewFor(
        withClosedCategory({
          '3': { [EVERYONE.toString()]: { allow: Permission.VIEW_CHANNEL, deny: 0n } },
        }),
        ANA,
        noRoles,
      );

      // The category shows to group what is visible; `voz` stays closed.
      expect(namesOf(view)).toEqual(['general', 'staff', 'charla']);
    });

    it('a loose channel inherits nothing from the categories', () => {
      const view = serverViewFor(
        serverData([channel(1n, 'general'), channel(2n, 'staff', { type: 'category' })], {
          '2': privateOverwrites,
        }),
        ANA,
        noRoles,
      );

      expect(namesOf(view)).toEqual(['general']);
    });

    it('the owner sees the closed category channels', () => {
      const view = serverViewFor(withClosedCategory(), OWNER, noRoles);
      expect(namesOf(view)).toEqual(['general', 'staff', 'charla', 'voz']);
    });
  });

  it('each channel carries the viewer permissions, already resolved', () => {
    const view = serverViewFor(
      serverData([channel(1n, 'general'), channel(2n, 'anuncios')], {
        '2': { [EVERYONE.toString()]: { allow: 0n, deny: Permission.SEND_MESSAGES } },
      }),
      ANA,
      noRoles,
    );

    const permissions = (name: string) =>
      BigInt(view?.channels.find((c) => c.name === name)?.permissions ?? '0');

    expect(permissions('general') & Permission.SEND_MESSAGES).toBe(Permission.SEND_MESSAGES);
    expect(permissions('anuncios') & Permission.SEND_MESSAGES).toBe(0n);
    expect(permissions('anuncios') & Permission.VIEW_CHANNEL).toBe(Permission.VIEW_CHANNEL);
  });

  it('each visible channel carries its VIEW_CHANNEL overwrites, and nothing else', () => {
    const view = serverViewFor(
      serverData(
        [
          channel(1n, 'general'),
          channel(2n, 'mods'),
          channel(3n, 'anuncios'),
          channel(4n, 'secreto'),
        ],
        {
          '2': {
            ...privateOverwrites,
            [MODS.toString()]: {
              allow: Permission.VIEW_CHANNEL | Permission.PIN_MESSAGES,
              deny: 0n,
            },
          },
          '3': { [EVERYONE.toString()]: { allow: 0n, deny: Permission.SEND_MESSAGES } },
          '4': privateOverwrites,
        },
      ),
      ANA,
      mod,
    );
    const find = (name: string) => view?.channels.find((c) => c.name === name);

    // Without overwrites, or with one that doesn't touch VIEW_CHANNEL, the field doesn't travel.
    expect(find('general')).not.toHaveProperty('viewOverwrites');
    expect(find('anuncios')).not.toHaveProperty('viewOverwrites');
    // Only the view bit: the rest of what the overwrite gives doesn't come out.
    expect(find('mods')?.viewOverwrites).toEqual({
      allow: [MODS.toString()],
      deny: [EVERYONE.toString()],
    });
    // Of what they don't see, nothing: not even the channel.
    expect(find('secreto')).toBeUndefined();
  });

  it('roles come out highest to lowest and the member record goes in `me`', () => {
    const view = serverViewFor(serverData([channel(1n, 'general')]), ANA, mod);

    expect(view?.roles.map((r) => r.id)).toEqual([MODS.toString(), EVERYONE.toString()]);
    expect(view?.me.roleIds).toEqual([MODS.toString()]);
  });

  it('`me` carries your profile in this server only when there is one (P3)', () => {
    const plain = serverViewFor(serverData([channel(1n, 'general')]), ANA, {
      ...noRoles,
      avatarUrl: null,
      bannerUrl: null,
      bio: null,
    });
    // Nothing in the READY for whoever uses the global one: not even the keys.
    expect(plain?.me).not.toHaveProperty('avatarUrl');
    expect(plain?.me).not.toHaveProperty('bannerUrl');
    expect(plain?.me).not.toHaveProperty('bio');

    const own = serverViewFor(serverData([channel(1n, 'general')]), ANA, {
      ...noRoles,
      avatarUrl: 'https://cdn/guild-avatars/1/2/3.png',
      bannerUrl: null,
      bio: 'Aquí',
    });
    expect(own?.me).toMatchObject({
      avatarUrl: 'https://cdn/guild-avatars/1/2/3.png',
      bio: 'Aquí',
    });
    expect(own?.me).not.toHaveProperty('bannerUrl');
  });

  it('emojis carry just enough to use them: id, name and whether they move', () => {
    const view = serverViewFor(serverData([channel(1n, 'general')]), ANA, noRoles);
    expect(view?.emojis).toEqual([{ id: '77', name: 'gato', animated: true }]);
  });

  it('raid protection travels the same for everyone, and the pause only if it still stands', () => {
    const base = serverData([channel(1n, 'general')]);
    const withLevel: ServerData = {
      ...base,
      guild: {
        ...base.guild,
        verificationLevel: 'member_age',
        minAccountAgeSeconds: 3600,
        raidAlerts: true,
        joinsPausedUntil: new Date(Date.now() + 60_000),
        joinsPausedByAlert: true,
      },
    };
    const view = serverViewFor(withLevel, ANA, noRoles);
    expect(view?.verificationLevel).toBe('member_age');
    expect(view?.minAccountAgeSeconds).toBe(3600);
    expect(view?.raidAlerts).toBe(true);
    expect(view?.joinsPause?.automatic).toBe(true);
    expect(view?.joinsPause?.until).not.toBeNull();

    // A pause that already ended doesn't travel; an endless one, with `until: null`.
    const now = Date.now();
    expect(
      securityOf({ ...withLevel.guild, joinsPausedUntil: new Date(now - 1) }, now).joinsPause,
    ).toBeNull();
    expect(
      securityOf(
        { ...withLevel.guild, joinsPausedUntil: JOIN_PAUSE_FOREVER, joinsPausedByAlert: false },
        now,
      ).joinsPause,
    ).toEqual({ until: null, automatic: false, staff: false });
    // Without touching anything: as the older servers were.
    expect(serverViewFor(base, ANA, noRoles)).toMatchObject({
      verificationLevel: 'none',
      minAccountAgeSeconds: 0,
      raidAlerts: false,
      joinsPause: null,
    });
  });

  it('a server without @everyone shows nothing', () => {
    expect(serverViewFor(serverData([channel(1n, 'general')], {}, []), ANA, noRoles)).toBeNull();
  });

  it('a ticket carries its ticket, only if visible; the other channels, nothing', () => {
    const ticket = {
      number: 7,
      status: 'open' as const,
      claimedBy: OWNER.toString(),
      openedBy: ANA.toString(),
    };
    const withTickets: ServerData = {
      ...serverData(
        [channel(1n, 'general'), channel(2n, 'ticket-0007'), channel(3n, 'ticket-0008')],
        {
          '3': privateOverwrites,
        },
      ),
      tickets: new Map([
        ['2', ticket],
        ['3', { ...ticket, number: 8 }],
      ]),
    };
    const view = serverViewFor(withTickets, ANA, noRoles);

    expect(view?.channels.find((c) => c.id === '2')?.ticket).toEqual(ticket);
    expect(view?.channels.find((c) => c.id === '1')).not.toHaveProperty('ticket');
    // The one they don't see doesn't show, nor its ticket.
    expect(view?.channels.some((c) => c.id === '3')).toBe(false);
  });
  describe('timed-out members and slow mode', () => {
    const inAnHour = new Date(Date.now() + 3_600_000);

    it('a timed-out member view carries the cut permissions and until when', () => {
      const view = serverViewFor(serverData([channel(1n, 'general')]), ANA, {
        ...noRoles,
        communicationDisabledUntil: inAnHour,
      });

      expect(view?.channels.map((c) => c.permissions)).toEqual([
        Permission.VIEW_CHANNEL.toString(),
      ]);
      expect(view?.permissions).toBe(Permission.VIEW_CHANNEL.toString());
      expect(view?.me.communicationDisabledUntil).toBe(inAnHour.toISOString());
    });

    it('an expired timeout cuts nothing', () => {
      const view = serverViewFor(serverData([channel(1n, 'general')]), ANA, {
        ...noRoles,
        communicationDisabledUntil: new Date(Date.now() - 1000),
      });
      expect(BigInt(view?.channels[0]?.permissions ?? '0')).toBe(DEFAULT_EVERYONE_PERMISSIONS);
    });

    it('it does not affect the owner', () => {
      const view = serverViewFor(serverData([channel(1n, 'general')]), OWNER, {
        ...noRoles,
        communicationDisabledUntil: inAnHour,
      });
      expect(BigInt(view?.permissions ?? '0') & Permission.ADMINISTRATOR).not.toBe(0n);
    });

    it('slow mode travels on the channels that have it, and only on those', () => {
      const view = serverViewFor(
        serverData([channel(1n, 'general'), channel(2n, 'lento', { rateLimitPerUser: 30 })]),
        ANA,
        noRoles,
      );
      const find = (name: string) => view?.channels.find((c) => c.name === name);
      expect(find('general')).not.toHaveProperty('rateLimitPerUser');
      expect(find('lento')?.rateLimitPerUser).toBe(30);
    });

    it('a voice channel status travels if it has one, and only on voice channels', () => {
      const view = serverViewFor(
        serverData([
          channel(1n, 'general', { voiceStatus: 'colado' }),
          channel(2n, 'Charla', { type: 'voice', voiceStatus: 'Ranked, no molestar' }),
          channel(3n, 'Sala', { type: 'voice' }),
        ]),
        ANA,
        noRoles,
      );
      const find = (name: string) => view?.channels.find((c) => c.name === name);
      expect(find('general')).not.toHaveProperty('voiceStatus');
      expect(find('Charla')?.voiceStatus).toBe('Ranked, no molestar');
      expect(find('Sala')).not.toHaveProperty('voiceStatus');
    });
  });
});

import type { ServerData } from '@klang/db';
import { Permission, toCompatId, type Server, type ServerChannel } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { diffSnapshots, snapshotOf } from './snapshots.js';

/**
 * The view diff (docs/03, the bot gateway): what a bot gets when its view of a server changes.
 * Pure: a hand-made view and the data it came from.
 */
const GUILD = '1000';
const EVERYONE = '1001';
const compat = (id: string): string => toCompatId(BigInt(id)).toString();

function channel(id: string, extra: Partial<ServerChannel> = {}): ServerChannel {
  return {
    id,
    guildId: GUILD,
    type: 'text',
    name: `channel-${id}`,
    topic: null,
    position: 0,
    parentId: null,
    lastMessageId: null,
    userLimit: null,
    permissions: Permission.VIEW_CHANNEL.toString(),
    ...extra,
  };
}

function view(channels: ServerChannel[], extra: Partial<Server> = {}): Server {
  return {
    id: GUILD,
    name: 'Server',
    iconUrl: null,
    bannerUrl: null,
    ownerId: '1',
    systemChannelId: null,
    welcomeMessages: false,
    memberCount: 3,
    tier: 0,
    tierExpiresAt: null,
    overture: null,
    verificationLevel: 'none',
    minAccountAgeSeconds: 0,
    raidAlerts: false,
    joinsPause: null,
    permissions: '0',
    channels,
    roles: [
      {
        id: EVERYONE,
        guildId: GUILD,
        name: '@everyone',
        color: 0,
        permissions: Permission.VIEW_CHANNEL.toString(),
        position: 0,
        hoist: false,
        mentionable: false,
        isEveryone: true,
      },
    ],
    emojis: [],
    stickers: [],
    me: { roleIds: [], nickname: null, joinedAt: new Date(0).toISOString() },
    ...extra,
  };
}

/** The data a view came from; `nsfw` lists the age-restricted channels (only the rows have it). */
function data(server: Server, nsfw: ReadonlySet<string> = new Set()): ServerData {
  return {
    roles: server.roles.map((role) => ({ id: BigInt(role.id), compatPermissions: null })),
    channels: server.channels.map((row) => ({
      id: BigInt(row.id),
      parentId: row.parentId === null ? null : BigInt(row.parentId),
      nsfw: nsfw.has(row.id),
    })),
    overwriteRows: new Map(),
  } as unknown as ServerData;
}

const snap = (server: Server) => snapshotOf(server, data(server), 0);

describe('the view diff', () => {
  it('nothing changed, nothing sent; a new last message isn’t a change', () => {
    const before = snap(view([channel('1')]));
    expect(diffSnapshots(before, snap(view([channel('1')])))).toEqual([]);
    expect(diffSnapshots(before, snap(view([channel('1', { lastMessageId: '99' })])))).toEqual([]);
  });

  it('a new channel in a new category: the category first', () => {
    const before = snap(view([channel('1')]));
    const after = snap(
      view([
        channel('1'),
        channel('3', { parentId: '2' }),
        channel('2', { type: 'category', name: 'Cat' }),
      ]),
    );
    const events = diffSnapshots(before, after);
    expect(events.map((event) => event.t)).toEqual(['CHANNEL_CREATE', 'CHANNEL_CREATE']);
    expect(events.map((event) => (event.d as { id: string }).id)).toEqual([
      compat('2'),
      compat('3'),
    ]);
    expect(events[1]?.d).toMatchObject({ parent_id: compat('2'), guild_id: compat(GUILD) });
  });

  it('a renamed channel is CHANNEL_UPDATE; one it no longer sees, CHANNEL_DELETE', () => {
    const before = snap(view([channel('1'), channel('2')]));
    const after = snap(view([channel('1', { name: 'renamed' })]));
    const events = diffSnapshots(before, after);
    expect(events.map((event) => event.t)).toEqual(['CHANNEL_UPDATE', 'CHANNEL_DELETE']);
    expect(events[0]?.d).toMatchObject({ id: compat('1'), name: 'renamed' });
    expect(events[1]?.d).toMatchObject({ id: compat('2') });
  });

  it('roles: created and changed before the channels, deleted after them', () => {
    const base = view([channel('1')]);
    const role = {
      id: '50',
      guildId: GUILD,
      name: 'Mods',
      color: 0,
      permissions: '0',
      position: 1,
      hoist: false,
      mentionable: false,
      isEveryone: false,
    };
    const withRole = view([channel('1'), channel('2')], { roles: [...base.roles, role] });
    const created = diffSnapshots(snap(base), snap(withRole));
    expect(created.map((event) => event.t)).toEqual(['GUILD_ROLE_CREATE', 'CHANNEL_CREATE']);
    expect(created[0]?.d).toMatchObject({ guild_id: compat(GUILD), role: { id: compat('50') } });

    const renamed = view([channel('1'), channel('2')], {
      roles: [...base.roles, { ...role, name: 'Moderators' }],
    });
    expect(diffSnapshots(snap(withRole), snap(renamed)).map((event) => event.t)).toEqual([
      'GUILD_ROLE_UPDATE',
    ]);

    const gone = diffSnapshots(snap(renamed), snap(base));
    expect(gone.map((event) => event.t)).toEqual(['CHANNEL_DELETE', 'GUILD_ROLE_DELETE']);
    expect(gone[0]?.d).toMatchObject({ id: compat('2') });
    expect(gone[1]?.d).toEqual({ guild_id: compat(GUILD), role_id: compat('50') });
  });

  it('an age-restricted channel says so, from its row, and switching it is CHANNEL_UPDATE', () => {
    const server = view([channel('1'), channel('2')]);
    const before = snapshotOf(server, data(server), 0);
    expect(before.channels.get('1')?.data.nsfw).toBe(false);
    const after = snapshotOf(server, data(server, new Set(['2'])), 0);
    expect(after.channels.get('2')?.data.nsfw).toBe(true);
    const events = diffSnapshots(before, after);
    expect(events.map((event) => event.t)).toEqual(['CHANNEL_UPDATE']);
    expect(events[0]?.d).toMatchObject({ id: compat('2'), nsfw: true });
  });

  it('the guild: GUILD_UPDATE when it changes, not for a new member', () => {
    const before = snap(view([channel('1')]));
    expect(diffSnapshots(before, snap(view([channel('1')], { memberCount: 4 })))).toEqual([]);
    const renamed = diffSnapshots(before, snap(view([channel('1')], { name: 'New name' })));
    expect(renamed.map((event) => event.t)).toEqual(['GUILD_UPDATE']);
    expect(renamed[0]?.d).toMatchObject({ id: compat(GUILD), name: 'New name' });
  });

  it('emojis and stickers: their own events with the whole list, and no GUILD_UPDATE', () => {
    const before = snap(view([channel('1')]));
    const emoji = { id: '1500', name: 'party', animated: false };
    const withEmoji = snap(view([channel('1')], { emojis: [emoji] }));
    const emojis = diffSnapshots(before, withEmoji);
    expect(emojis).toEqual([
      {
        t: 'GUILD_EMOJIS_UPDATE',
        d: {
          guild_id: compat(GUILD),
          emojis: [expect.objectContaining({ id: compat('1500'), name: 'party' }) as unknown],
        },
      },
    ]);
    const sticker = { id: '1600', name: 'wave', emoji: '👋', animated: false };
    const stickers = diffSnapshots(
      withEmoji,
      snap(view([channel('1')], { emojis: [emoji], stickers: [sticker] })),
    );
    expect(stickers.map((event) => event.t)).toEqual(['GUILD_STICKERS_UPDATE']);
    expect(stickers[0]?.d).toMatchObject({
      guild_id: compat(GUILD),
      stickers: [{ id: compat('1600'), name: 'wave', tags: '👋' }],
    });
    // Deleting the last one sends the empty list.
    expect(diffSnapshots(withEmoji, before)).toEqual([
      { t: 'GUILD_EMOJIS_UPDATE', d: { guild_id: compat(GUILD), emojis: [] } },
    ]);
  });
});

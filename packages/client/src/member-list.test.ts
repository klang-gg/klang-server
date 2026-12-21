import type { GuildMember, GuildRole, PresenceStatus } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { memberListRows, shownPresence } from './member-list.js';

function member(id: string, name: string, roleIds: string[] = [], bot = false): GuildMember {
  return {
    guildId: '1',
    user: {
      id,
      username: name.toLowerCase(),
      displayName: name,
      avatarUrl: null,
      status: 'offline',
      ...(bot ? { bot: true } : {}),
    } as GuildMember['user'],
    roleIds,
    nickname: null,
    joinedAt: '2026-01-01T00:00:00.000Z',
  };
}

const role = (id: string, name: string, position: number, hoist: boolean) =>
  ({ id, name, position, hoist, isEveryone: false, color: 0 }) as GuildRole;

describe('memberListRows (the member list of a channel, web and phone)', () => {
  const presences: Record<string, PresenceStatus> = {
    '1': 'online',
    '2': 'idle',
    '3': 'offline',
    '4': 'dnd',
    '5': 'invisible',
  };
  const presenceOf = (user: { id: string; status: PresenceStatus }) =>
    presences[user.id] ?? user.status;
  const members = [
    member('1', 'Zoe', ['mods']),
    member('2', 'Ana'),
    member('3', 'Bea', ['mods']),
    member('4', 'Carl', ['admins', 'mods']),
    member('5', 'Dani'),
    member('6', 'Robot', [], true),
    member('7', 'Hidden'),
  ];
  const roles = [role('mods', 'Mods', 2, true), role('admins', 'Admins', 5, true)];

  const rows = memberListRows({
    members,
    roles,
    sees: (userId) => userId !== '7',
    presenceOf,
    compare: (a, b) => a.localeCompare(b),
    titles: { online: 'Online', offline: 'Offline' },
  });
  const flat = rows.map((row) =>
    row.kind === 'group'
      ? `# ${row.title} ${String(row.count)}`
      : `${row.member.user.displayName}${row.dimmed ? ' (dimmed)' : ''}`,
  );

  it('hoisted roles first (highest first), then online, then offline dimmed; by name', () => {
    expect(flat).toEqual([
      '# Admins 1',
      'Carl',
      '# Mods 1',
      'Zoe',
      '# Online 2',
      'Ana',
      'Robot',
      '# Offline 2',
      'Bea (dimmed)',
      'Dani (dimmed)',
    ]);
  });

  it('only who sees the channel, and the groups count only them', () => {
    expect(flat.some((line) => line.startsWith('Hidden'))).toBe(false);
  });

  it('a bot never shows a presence dot', () => {
    expect(shownPresence({ id: '6', status: 'offline', bot: true }, presenceOf)).toBeUndefined();
    expect(shownPresence({ id: '2', status: 'offline' }, presenceOf)).toBe('idle');
  });
});

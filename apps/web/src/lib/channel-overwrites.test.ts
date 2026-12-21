import type { GuildMember } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  MEMBER_RESULTS,
  blankOverwrite,
  memberCandidates,
  memberName,
  revertOverwrite,
} from './channel-overwrites.js';
import type { Overwrite } from './servers.js';

function member(id: string, displayName: string, username: string, nickname: string | null = null) {
  return {
    guildId: '1',
    user: { id, displayName, username },
    roleIds: [],
    nickname,
    joinedAt: '2026-12-07T00:00:00.000Z',
  } as unknown as GuildMember;
}

const compare = (a: string, b: string) => a.localeCompare(b, 'es', { sensitivity: 'base' });
const ids = (list: readonly GuildMember[]) => list.map((m) => m.user.id);

const ana = member('10', 'Ana', 'ana_g');
const luis = member('11', 'Luis', 'luisito', 'El Capi');
const marta = member('12', 'Marta', 'marta99');
const bea = member('13', 'Beatriz', 'bea');

describe('who can be added to a channel’s permissions', () => {
  it('without typing, the loaded members in order, without who already has an overwrite', () => {
    const list = memberCandidates([marta, ana, luis, bea], '', new Set(['12']), compare);
    // Luis goes by his name in the server.
    expect(ids(list)).toEqual(['10', '13', '11']);
  });

  it('typing, by the name in the server, the display name or the username, without case', () => {
    expect(ids(memberCandidates([ana, luis, marta], 'capi', new Set(), compare))).toEqual(['11']);
    expect(ids(memberCandidates([ana, luis, marta], 'LUIS', new Set(), compare))).toEqual(['11']);
    expect(ids(memberCandidates([ana, luis, marta], '99', new Set(), compare))).toEqual(['12']);
    expect(memberCandidates([ana, luis, marta], 'nobody', new Set(), compare)).toEqual([]);
  });

  it('what the gateway found counts once, even if it was loaded too', () => {
    const found = member('11', 'Luis', 'luisito', 'El Capi');
    expect(ids(memberCandidates([ana, luis, found], 'l', new Set(), compare))).toEqual(['11']);
  });

  it('shows a handful at most: the rest, typing more', () => {
    const many = Array.from({ length: 20 }, (_, k) =>
      member(String(100 + k), `Person ${String(k).padStart(2, '0')}`, `p${String(k)}`),
    );
    const list = memberCandidates(many, 'person', new Set(), compare);
    expect(list).toHaveLength(MEMBER_RESULTS);
    expect(list.map(memberName)[0]).toBe('Person 00');
  });
});

describe('a refused save', () => {
  const blank = blankOverwrite('11', 'member');
  const tried: Overwrite = { ...blank, allow: '1024' };

  it('takes the row back to what it had', () => {
    expect(revertOverwrite({ '11': tried }, tried, blank)).toEqual({ '11': blank });
  });

  it('without anything before, the local copy goes and what arrived is shown', () => {
    const everyone: Overwrite = { targetId: '1', targetType: 'role', allow: '0', deny: '1024' };
    expect(revertOverwrite({ '1': everyone, '11': blank }, everyone, undefined)).toEqual({
      '11': blank,
    });
  });

  it('leaves a newer change alone', () => {
    const newer: Overwrite = { ...blank, deny: '2048' };
    expect(revertOverwrite({ '11': newer }, tried, blank)).toEqual({ '11': newer });
  });

  it('a role or member just added starts blank: what their roles say', () => {
    expect(blankOverwrite('5', 'role')).toEqual({
      targetId: '5',
      targetType: 'role',
      allow: '0',
      deny: '0',
    });
  });
});

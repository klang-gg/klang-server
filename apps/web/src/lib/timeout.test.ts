import { useGatewayStore } from '@klang/client/gateway-store';
import type { GuildMember } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { ownTimeoutChange, isMemberTimedOutNow, roundTimeoutDuration } from './timeout.js';

const NOW = Date.parse('2026-10-12T22:00:00Z');
const IN_FIVE_MINUTES = new Date(NOW + 300_000).toISOString();

function member(userId: string, guildId: string, until: string | null): GuildMember {
  return {
    guildId,
    user: {
      id: userId,
      username: `p${userId}`,
      displayName: null,
      avatarUrl: null,
      status: 'online',
    },
    roleIds: [],
    nickname: null,
    joinedAt: '2026-10-01T00:00:00Z',
    communicationDisabledUntil: until,
  } as unknown as GuildMember;
}

describe('being timed out, according to the member', () => {
  it('compares with the time: in the past it no longer is', () => {
    expect(isMemberTimedOutNow(member('2', '1', IN_FIVE_MINUTES), NOW)).toBe(true);
    expect(isMemberTimedOutNow(member('2', '1', IN_FIVE_MINUTES), NOW + 300_001)).toBe(false);
    expect(isMemberTimedOutNow(member('2', '1', null), NOW)).toBe(false);
    expect(isMemberTimedOutNow(undefined, NOW)).toBe(false);
  });
});

describe('the notice to whoever is timed out', () => {
  it('only for their own member, once per timeout, and again when it is removed', () => {
    // Someone else's tells them nothing.
    expect(ownTimeoutChange(member('2', '10', IN_FIVE_MINUTES), '1', NOW)).toBeNull();

    expect(ownTimeoutChange(member('1', '10', IN_FIVE_MINUTES), '1', NOW)).toBe('timedOut');
    // Another member of theirs with the same timeout (a role, a nickname): nothing new.
    expect(ownTimeoutChange(member('1', '10', IN_FIVE_MINUTES), '1', NOW)).toBeNull();
    // It gets extended: they're told again.
    const inAnHour = new Date(NOW + 3_600_000).toISOString();
    expect(ownTimeoutChange(member('1', '10', inAnHour), '1', NOW)).toBe('timedOut');

    expect(ownTimeoutChange(member('1', '10', null), '1', NOW)).toBe('released');
    expect(ownTimeoutChange(member('1', '10', null), '1', NOW)).toBeNull();
  });

  it('a member without timeout in a server where it was not timed out says nothing', () => {
    expect(ownTimeoutChange(member('1', '20', null), '1', NOW)).toBeNull();
    expect(ownTimeoutChange(member('1', '20', null), undefined, NOW)).toBeNull();
  });

  it('the duration counts as chosen, without the milliseconds it takes to arrive', () => {
    expect(roundTimeoutDuration(299.6)).toBe(300);
    expect(roundTimeoutDuration(86_399.2)).toBe(86_400);
    expect(roundTimeoutDuration(59.4)).toBe(59);
  });
});

describe('the reducer keeps the timeout of each member', () => {
  it('GUILD_MEMBER_UPDATE with communicationDisabledUntil stays in the list, and when removed, too', () => {
    const { onMemberUpsert } = useGatewayStore.getState();
    onMemberUpsert(member('5', '30', IN_FIVE_MINUTES), false);
    expect(useGatewayStore.getState().members['30']?.['5']?.communicationDisabledUntil).toBe(
      IN_FIVE_MINUTES,
    );
    onMemberUpsert(member('5', '30', null), false);
    expect(useGatewayStore.getState().members['30']?.['5']?.communicationDisabledUntil).toBeNull();
  });
});

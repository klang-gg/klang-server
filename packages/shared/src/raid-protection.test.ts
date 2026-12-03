import { describe, expect, it } from 'vitest';

import { ALL_PERMISSIONS, DEFAULT_EVERYONE_PERMISSIONS, Permission } from './permissions.js';
import {
  RAID_ALERT,
  MIN_ACCOUNT_AGES,
  VERIFICATION_WAIT_SECONDS,
  VERIFICATION_GATED_PERMISSIONS,
  VERIFICATION_LEVELS,
  JOIN_PAUSE_FOREVER,
  securityChangesSchema,
  isVerificationExempt,
  joinPauseUntil,
  parseVerificationDetails,
  serverJoinDenial,
  verificationLevelFromDiscord,
  isJoinsPauseActive,
  activeJoinsPause,
  pauseJoinsSchema,
  triggersRaidAlert,
  raidAlertThreshold,
  pendingVerification,
  type VerificationSubject,
  type VerificationLevel,
  type ServerJoinDenial,
  type PendingVerification,
} from './raid-protection.js';

const NOW = Date.parse('2026-10-24T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Someone who meets everything: registered, verified, account from a year ago and in since yesterday. */
const VETERAN = {
  anonymous: false,
  emailVerified: true,
  accountCreatedAt: NOW - 365 * DAY,
  memberSince: NOW - DAY,
} satisfies Partial<VerificationSubject>;

const withLevel = (
  level: VerificationLevel,
  person: Partial<VerificationSubject> = {},
): VerificationSubject => ({ level, ...VETERAN, ...person });

describe('pendingVerification', () => {
  it('without a level, nobody waits: not even a guest who just arrived', () => {
    expect(
      pendingVerification(
        withLevel('none', {
          anonymous: true,
          emailVerified: false,
          accountCreatedAt: NOW,
          memberSince: NOW,
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it('whoever meets everything writes at any level', () => {
    for (const level of VERIFICATION_LEVELS) {
      expect(pendingVerification(withLevel(level), NOW)).toBeNull();
    }
  });

  it('"registered": a guest is asked to register, with no time', () => {
    expect(pendingVerification(withLevel('registered', { anonymous: true }), NOW)).toEqual({
      requirement: 'registered',
      until: null,
    } satisfies PendingVerification);
    // Without verifying the email it's enough to be registered.
    expect(pendingVerification(withLevel('registered', { emailVerified: false }), NOW)).toBeNull();
  });

  it('"email": the verified email is required (and before that, registering)', () => {
    expect(pendingVerification(withLevel('email', { emailVerified: false }), NOW)).toEqual({
      requirement: 'email',
      until: null,
    } satisfies PendingVerification);
    expect(
      pendingVerification(withLevel('email', { anonymous: true, emailVerified: false }), NOW),
    ).toEqual({ requirement: 'registered', until: null } satisfies PendingVerification);
    // An account from a minute ago with a verified email writes: the age is another level.
    expect(
      pendingVerification(withLevel('email', { accountCreatedAt: NOW - MINUTE }), NOW),
    ).toBeNull();
  });

  it('"account older than 10 min": says when they will be able to, and stacks the previous ones', () => {
    const created = NOW - 3 * MINUTE;
    expect(
      pendingVerification(withLevel('account_age', { accountCreatedAt: created }), NOW),
    ).toEqual({
      requirement: 'account_age',
      until: created + VERIFICATION_WAIT_SECONDS * 1000,
    } satisfies PendingVerification);
    // Right at 10 minutes they can.
    expect(
      pendingVerification(
        withLevel('account_age', { accountCreatedAt: NOW - VERIFICATION_WAIT_SECONDS * 1000 }),
        NOW,
      ),
    ).toBeNull();
    // With an old account but no verified email, the email comes first.
    expect(pendingVerification(withLevel('account_age', { emailVerified: false }), NOW)).toEqual({
      requirement: 'email',
      until: null,
    } satisfies PendingVerification);
    // Time in the server doesn't count at this level.
    expect(pendingVerification(withLevel('account_age', { memberSince: NOW }), NOW)).toBeNull();
  });

  it('"member for more than 10 min": counts from when they joined, and requires the previous ones', () => {
    const joined = NOW - 4 * MINUTE;
    expect(pendingVerification(withLevel('member_age', { memberSince: joined }), NOW)).toEqual({
      requirement: 'member_age',
      until: joined + 10 * MINUTE,
    } satisfies PendingVerification);
    // A new account that just joined: first the account age.
    expect(
      pendingVerification(
        withLevel('member_age', { accountCreatedAt: NOW - MINUTE, memberSince: NOW }),
        NOW,
      ),
    ).toEqual({
      requirement: 'account_age',
      until: NOW - MINUTE + 10 * MINUTE,
    } satisfies PendingVerification);
    // A guest: registering, which is the first thing they can do.
    expect(
      pendingVerification(
        withLevel('member_age', { anonymous: true, emailVerified: false, memberSince: NOW }),
        NOW,
      ),
    ).toEqual({ requirement: 'registered', until: null } satisfies PendingVerification);
  });

  it('the wait ends on its own: the same person, later, can', () => {
    const data = withLevel('member_age', { memberSince: NOW });
    expect(pendingVerification(data, NOW)).not.toBeNull();
    expect(pendingVerification(data, NOW + 10 * MINUTE)).toBeNull();
  });
});

describe('isVerificationExempt', () => {
  it('the owner, any role or ADMINISTRATOR skip it', () => {
    const base: Parameters<typeof isVerificationExempt>[0] = {
      isOwner: false,
      roles: 0,
      permissions: DEFAULT_EVERYONE_PERMISSIONS,
    };
    expect(isVerificationExempt(base)).toBe(false);
    expect(isVerificationExempt({ ...base, isOwner: true })).toBe(true);
    expect(isVerificationExempt({ ...base, roles: 1 })).toBe(true);
    expect(isVerificationExempt({ ...base, permissions: ALL_PERMISSIONS })).toBe(true);
    expect(isVerificationExempt({ ...base, permissions: Permission.ADMINISTRATOR })).toBe(true);
  });

  it('a moderation permission on @everyone is not enough: a role is needed', () => {
    expect(
      isVerificationExempt({
        isOwner: false,
        roles: 0,
        permissions: DEFAULT_EVERYONE_PERMISSIONS | Permission.MANAGE_MESSAGES,
      }),
    ).toBe(false);
  });

  it('what the level requires is writing, attaching and reacting, nothing else', () => {
    expect(VERIFICATION_GATED_PERMISSIONS).toBe(
      Permission.SEND_MESSAGES | Permission.ATTACH_FILES | Permission.ADD_REACTIONS,
    );
  });
});

describe('verificationLevelFromDiscord', () => {
  it('translates the five Discord levels, and anything odd is none', () => {
    expect(verificationLevelFromDiscord(0)).toBe('none');
    expect(verificationLevelFromDiscord(1)).toBe('email');
    expect(verificationLevelFromDiscord(2)).toBe('account_age');
    expect(verificationLevelFromDiscord(3)).toBe('member_age');
    expect(verificationLevelFromDiscord(4)).toBe('member_age');
    expect(verificationLevelFromDiscord(9)).toBe('none');
    expect(verificationLevelFromDiscord(null)).toBe('none');
    expect(verificationLevelFromDiscord(undefined)).toBe('none');
  });
});

describe('pausing joins', () => {
  it('only the menu durations, or forever', () => {
    expect(pauseJoinsSchema.safeParse({ durationSeconds: 3600 }).success).toBe(true);
    expect(pauseJoinsSchema.safeParse({ durationSeconds: 21_600 }).success).toBe(true);
    expect(pauseJoinsSchema.safeParse({ durationSeconds: 86_400 }).success).toBe(true);
    expect(pauseJoinsSchema.safeParse({ durationSeconds: null }).success).toBe(true);
    expect(pauseJoinsSchema.safeParse({ durationSeconds: 60 }).success).toBe(false);
    expect(pauseJoinsSchema.safeParse({}).success).toBe(false);
    expect(pauseJoinsSchema.safeParse({ durationSeconds: 3600, otra: 1 }).success).toBe(false);
  });

  it('is stored until its time, or forever', () => {
    expect(joinPauseUntil(3600, NOW).getTime()).toBe(NOW + HOUR);
    expect(joinPauseUntil(null, NOW)).toEqual(JOIN_PAUSE_FOREVER);
  });

  it('outwards: null if there is none or it ended; until null if it is forever', () => {
    expect(activeJoinsPause(null, false, NOW)).toBeNull();
    expect(activeJoinsPause(new Date(NOW - 1), false, NOW)).toBeNull();
    expect(activeJoinsPause(new Date(NOW + HOUR), true, NOW)).toEqual({
      until: new Date(NOW + HOUR).toISOString(),
      automatic: true,
      staff: false,
    });
    expect(activeJoinsPause(JOIN_PAUSE_FOREVER, false, NOW)).toEqual({
      until: null,
      automatic: false,
      staff: false,
    });
    // The staff's (0.0.22): the owner can't lift it.
    expect(activeJoinsPause(new Date(NOW + HOUR), false, NOW, true)?.staff).toBe(true);
  });

  it('the web compares it with the clock', () => {
    expect(isJoinsPauseActive(null, NOW)).toBe(false);
    expect(isJoinsPauseActive({ until: null, automatic: false }, NOW)).toBe(true);
    expect(
      isJoinsPauseActive({ until: new Date(NOW + 1).toISOString(), automatic: true }, NOW),
    ).toBe(true);
    expect(isJoinsPauseActive({ until: new Date(NOW).toISOString(), automatic: true }, NOW)).toBe(
      false,
    );
  });
});

describe('serverJoinDenial', () => {
  const base: Parameters<typeof serverJoinDenial>[0] = {
    pausedUntil: null,
    minSeconds: 0,
    accountCreatedAt: NOW - MINUTE,
  };

  it('without a pause or a minimum, anyone joins, also an account from a minute ago', () => {
    expect(serverJoinDenial(base, NOW)).toBeNull();
  });

  it('with a pause nobody joins, and it says until when', () => {
    expect(serverJoinDenial({ ...base, pausedUntil: new Date(NOW + HOUR) }, NOW)).toEqual({
      reason: 'paused',
      until: NOW + HOUR,
    } satisfies ServerJoinDenial);
    expect(serverJoinDenial({ ...base, pausedUntil: JOIN_PAUSE_FOREVER }, NOW)).toEqual({
      reason: 'paused',
      until: null,
    } satisfies ServerJoinDenial);
    // A pause that already ended doesn't count.
    expect(serverJoinDenial({ ...base, pausedUntil: new Date(NOW - 1) }, NOW)).toBeNull();
  });

  it('the pause comes before the age', () => {
    expect(
      serverJoinDenial(
        { pausedUntil: new Date(NOW + HOUR), minSeconds: 86_400, accountCreatedAt: NOW },
        NOW,
      )?.reason,
    ).toBe('paused');
  });

  it('an account newer than the minimum waits until it meets it', () => {
    expect(
      serverJoinDenial({ ...base, minSeconds: 3600, accountCreatedAt: NOW - MINUTE }, NOW),
    ).toEqual({
      reason: 'accountAge',
      until: NOW - MINUTE + HOUR,
      minSeconds: 3600,
    } satisfies ServerJoinDenial);
    expect(
      serverJoinDenial({ ...base, minSeconds: 3600, accountCreatedAt: NOW - HOUR }, NOW),
    ).toBeNull();
  });

  it('the menu ages and nothing else', () => {
    expect(MIN_ACCOUNT_AGES).toEqual([0, 600, 3600, 86_400, 604_800]);
    for (const value of MIN_ACCOUNT_AGES) {
      expect(securityChangesSchema.safeParse({ minAccountAgeSeconds: value }).success).toBe(true);
    }
    expect(securityChangesSchema.safeParse({ minAccountAgeSeconds: 120 }).success).toBe(false);
    expect(securityChangesSchema.safeParse({ verificationLevel: 'phone' }).success).toBe(false);
  });
});

describe('the raid alert', () => {
  it('the threshold: 15 at least, 5 % of the members and 100 at most', () => {
    expect(raidAlertThreshold(0)).toBe(15);
    expect(raidAlertThreshold(10)).toBe(15);
    expect(raidAlertThreshold(300)).toBe(15);
    expect(raidAlertThreshold(301)).toBe(16);
    expect(raidAlertThreshold(1000)).toBe(50);
    expect(raidAlertThreshold(2000)).toBe(100);
    expect(raidAlertThreshold(1_000_000)).toBe(100);
  });

  const old = NOW - 30 * DAY;
  const base: Parameters<typeof triggersRaidAlert>[0] = {
    enabled: true,
    joins: 15,
    members: 40,
    serverCreatedAt: old,
    paused: false,
  };

  it('fires on reaching the threshold in the window', () => {
    expect(triggersRaidAlert(base, NOW)).toBe(true);
    expect(triggersRaidAlert({ ...base, joins: 14 }, NOW)).toBe(false);
    expect(triggersRaidAlert({ ...base, members: 1000, joins: 49 }, NOW)).toBe(false);
    expect(triggersRaidAlert({ ...base, members: 1000, joins: 50 }, NOW)).toBe(true);
  });

  it('turned off, or with joins already paused, does nothing', () => {
    expect(triggersRaidAlert({ ...base, enabled: false }, NOW)).toBe(false);
    expect(triggersRaidAlert({ ...base, paused: true }, NOW)).toBe(false);
  });

  it('does not look at the server first 24 hours: a community that moves joins all at once', () => {
    expect(triggersRaidAlert({ ...base, joins: 500, serverCreatedAt: NOW - HOUR }, NOW)).toBe(
      false,
    );
    expect(
      triggersRaidAlert({ ...base, serverCreatedAt: NOW - RAID_ALERT.graceSeconds * 1000 }, NOW),
    ).toBe(true);
  });
});

describe('parseVerificationDetails', () => {
  it('reads the 4060 one and does not trust what lacks its shape', () => {
    expect(
      parseVerificationDetails({
        verification: {
          level: 'member_age',
          requirement: 'member_age',
          until: '2026-10-24T12:10:00.000Z',
        },
      }),
    ).toEqual({
      level: 'member_age',
      requirement: 'member_age',
      until: '2026-10-24T12:10:00.000Z',
    });
    expect(parseVerificationDetails({ verification: { level: 'x' } })).toBeNull();
    expect(parseVerificationDetails(null)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';

import {
  ownershipTransferRefusal,
  transferOwnershipSchema,
  type OwnershipCandidate,
} from './ownership.js';

/** Transferring a server's ownership (docs/02, ownership transfer). */
const OWNER = '100';

function candidate(overrides: Partial<OwnershipCandidate> = {}): OwnershipCandidate {
  return {
    userId: '200',
    isMember: true,
    isAnonymous: false,
    isBot: false,
    unavailable: false,
    ...overrides,
  };
}

describe('ownershipTransferRefusal', () => {
  it('lets the server go to a registered member', () => {
    expect(ownershipTransferRefusal(OWNER, candidate())).toBeNull();
  });

  it('says why not, in order', () => {
    expect(ownershipTransferRefusal(OWNER, candidate({ userId: OWNER }))).toBe('self');
    expect(ownershipTransferRefusal(OWNER, candidate({ isMember: false }))).toBe('not_member');
    expect(ownershipTransferRefusal(OWNER, candidate({ isBot: true }))).toBe('bot');
    expect(ownershipTransferRefusal(OWNER, candidate({ isAnonymous: true }))).toBe('anonymous');
    expect(ownershipTransferRefusal(OWNER, candidate({ unavailable: true }))).toBe('unavailable');
    // Someone outside is "not a member" before anything about their account: it doesn't tell
    // whether a stranger's account is a guest's or deleted.
    expect(ownershipTransferRefusal(OWNER, candidate({ isMember: false, isAnonymous: true }))).toBe(
      'not_member',
    );
  });
});

describe('transferOwnershipSchema', () => {
  it('asks for whom and the password; the code, only if given, of six digits', () => {
    expect(transferOwnershipSchema.safeParse({ userId: '200', password: 'x' }).success).toBe(true);
    expect(
      transferOwnershipSchema.safeParse({ userId: '200', password: 'x', code: ' 123456 ' }).data
        ?.code,
    ).toBe('123456');
    expect(transferOwnershipSchema.safeParse({ userId: '200' }).success).toBe(false);
    expect(transferOwnershipSchema.safeParse({ userId: 'ana', password: 'x' }).success).toBe(false);
    expect(
      transferOwnershipSchema.safeParse({ userId: '200', password: 'x', code: '12' }).success,
    ).toBe(false);
  });

  it('is closed: nothing else gets in', () => {
    expect(
      transferOwnershipSchema.safeParse({ userId: '200', password: 'x', tier: 2 }).success,
    ).toBe(false);
  });
});

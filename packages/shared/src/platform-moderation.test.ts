import { describe, expect, it } from 'vitest';

import { createSanctionSchema, preventsAccess } from './platform-moderation.js';

describe('whether a sanction prevents access', () => {
  const now = new Date('2026-10-07T10:00:00Z');
  const tomorrow = new Date('2026-10-08T10:00:00Z');
  const yesterday = new Date('2026-10-06T10:00:00Z');

  it('a ban prevents access, unless revoked', () => {
    expect(preventsAccess({ type: 'ban', expiresAt: null, revokedAt: null }, now)).toBe(true);
    expect(preventsAccess({ type: 'ban', expiresAt: null, revokedAt: yesterday }, now)).toBe(false);
  });

  it('a suspension, only while it lasts', () => {
    expect(preventsAccess({ type: 'suspension', expiresAt: tomorrow, revokedAt: null }, now)).toBe(
      true,
    );
    expect(preventsAccess({ type: 'suspension', expiresAt: yesterday, revokedAt: null }, now)).toBe(
      false,
    );
  });

  it('a warning prevents nothing', () => {
    expect(preventsAccess({ type: 'warning', expiresAt: null, revokedAt: null }, now)).toBe(false);
  });
});

describe('createSanctionSchema', () => {
  it('a server gets suspended; a person, the rest', () => {
    expect(
      createSanctionSchema.safeParse({
        type: 'guild_suspension',
        guildId: '1',
        reason: 'spam masivo',
      }).success,
    ).toBe(true);
    expect(
      createSanctionSchema.safeParse({ type: 'ban', guildId: '1', reason: 'spam masivo' }).success,
    ).toBe(false);
  });

  it('a suspension needs a duration', () => {
    expect(
      createSanctionSchema.safeParse({ type: 'suspension', userId: '1', reason: 'acoso grave' })
        .success,
    ).toBe(false);
    expect(
      createSanctionSchema.safeParse({
        type: 'suspension',
        userId: '1',
        reason: 'acoso grave',
        durationHours: 72,
      }).success,
    ).toBe(true);
  });
});

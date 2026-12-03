import type { schema } from '@klang/db';
import { publicUserSchema } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { toOwnUser, toPublicUser } from './serializers.js';

/** A `users` row as Drizzle reads it, with nothing out of the ordinary. */
function userRow(extra: Partial<typeof schema.users.$inferSelect> = {}) {
  const row: typeof schema.users.$inferSelect = {
    id: 1234567890123456789n,
    username: 'ana',
    displayName: 'Ana',
    avatarUrl: null,
    bannerUrl: null,
    accentColor: null,
    bio: null,
    pronouns: null,
    customStatusText: null,
    customStatusEmoji: null,
    customStatusExpiresAt: null,
    profileColors: null,
    profileLinks: null,
    isAnonymous: false,
    bot: false,
    twoFactorEnabled: false,
    email: 'ana@example.com',
    emailVerified: true,
    status: 'online',
    overtureBadge: null,
    flags: 0n,
    createdAt: new Date('2026-11-14T00:00:00.000Z'),
    updatedAt: new Date('2026-11-14T00:00:00.000Z'),
    deletedAt: null,
    deletionScheduledFor: null,
  };
  return { ...row, ...extra };
}

describe('the BOT tag in what the API sends (0.0.25, docs/03)', () => {
  it('a bot goes out with `bot: true`, to others and to itself', () => {
    const bot = userRow({ bot: true, email: '1234567890123456789@bots.invalid' });
    expect(toPublicUser(bot).bot).toBe(true);
    expect(toOwnUser(bot).bot).toBe(true);
    expect(publicUserSchema.parse(toPublicUser(bot)).bot).toBe(true);
  });

  it('a person has no `bot` key at all: their copies stay byte for byte as before', () => {
    expect(toPublicUser(userRow())).not.toHaveProperty('bot');
    expect(toOwnUser(userRow())).not.toHaveProperty('bot');
  });
});

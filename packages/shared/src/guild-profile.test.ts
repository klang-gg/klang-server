import { describe, expect, it } from 'vitest';

import {
  GUILD_BIO_MAX_LENGTH,
  guildProfileValue,
  updateGuildProfileSchema,
  withGuildProfile,
} from './guild-profile.js';

const user = {
  id: '1',
  avatarUrl: 'https://cdn/avatars/1/2.png',
  bannerUrl: null,
  bio: 'Global bio',
};

describe('guildProfileValue', () => {
  it('the server’s one wins; null, undefined or empty fall back to the global one', () => {
    expect(guildProfileValue('server', 'global')).toBe('server');
    expect(guildProfileValue(null, 'global')).toBe('global');
    expect(guildProfileValue(undefined, 'global')).toBe('global');
    expect(guildProfileValue('', 'global')).toBe('global');
    expect(guildProfileValue(null, null)).toBeNull();
  });
});

describe('withGuildProfile', () => {
  it('outside a server (or without the member loaded) it is the same object', () => {
    expect(withGuildProfile(user, null)).toBe(user);
    expect(withGuildProfile(user, undefined)).toBe(user);
    // A member from before 0.0.28 carries none of the three.
    expect(withGuildProfile(user, {})).toBe(user);
  });

  it('each piece on its own: the server’s where there is one, the global one elsewhere', () => {
    const shown = withGuildProfile(user, {
      avatarUrl: 'https://cdn/guild-avatars/9/1/3.png',
      bannerUrl: null,
      bio: null,
    });
    expect(shown).toEqual({
      ...user,
      avatarUrl: 'https://cdn/guild-avatars/9/1/3.png',
    });
    // The rest of the user stays as it was.
    expect(shown.id).toBe('1');

    expect(
      withGuildProfile(user, { bannerUrl: 'https://cdn/guild-banners/9/1/4.png', bio: 'Aquí' }),
    ).toEqual({ ...user, bannerUrl: 'https://cdn/guild-banners/9/1/4.png', bio: 'Aquí' });
  });
});

describe('updateGuildProfileSchema', () => {
  it('empty or null removes it; the text is trimmed', () => {
    expect(updateGuildProfileSchema.parse({ bio: '' })).toEqual({ bio: null });
    expect(updateGuildProfileSchema.parse({ bio: '   ' })).toEqual({ bio: null });
    expect(updateGuildProfileSchema.parse({ bio: null })).toEqual({ bio: null });
    expect(updateGuildProfileSchema.parse({ bio: '  Hola  ' })).toEqual({ bio: 'Hola' });
  });

  it('190 characters at most, and nothing else in the body', () => {
    expect(
      updateGuildProfileSchema.safeParse({ bio: 'a'.repeat(GUILD_BIO_MAX_LENGTH) }).success,
    ).toBe(true);
    expect(
      updateGuildProfileSchema.safeParse({ bio: 'a'.repeat(GUILD_BIO_MAX_LENGTH + 1) }).success,
    ).toBe(false);
    expect(updateGuildProfileSchema.safeParse({ bio: 'x', avatarUrl: 'y' }).success).toBe(false);
    expect(updateGuildProfileSchema.safeParse({}).success).toBe(false);
  });
});

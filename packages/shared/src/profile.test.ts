import { describe, expect, it } from 'vitest';

import {
  PRONOUNS_MAX_LENGTH,
  profileColorsSchema,
  profileLinksInputSchema,
  pronounsSchema,
  sameProfile,
  profileOf,
  publicProfileSchema,
  publicUserSchema,
  userSettingsSchema,
  type PublicUser,
} from './user.js';

const ana: PublicUser = {
  id: '1',
  username: 'ana',
  displayName: 'Ana',
  avatarUrl: null,
  bannerUrl: null,
  accentColor: null,
  bio: null,
  isAnonymous: false,
  email: 'ana@ejemplo.com',
  emailVerified: true,
  status: 'invisible',
  flags: '0',
  overture: null,
  createdAt: '2026-10-01T00:00:00.000Z',
};

describe('profileOf', () => {
  it('keeps what is visible: neither the email nor the status', () => {
    const profile = profileOf(ana);
    expect(profile).not.toHaveProperty('email');
    expect(profile).not.toHaveProperty('status');
    expect(profile).not.toHaveProperty('emailVerified');
    expect(publicProfileSchema.strict().parse(profile)).toEqual(profile);
  });
});

describe('sameProfile', () => {
  it('is equal even if what is not visible changes', () => {
    const again: PublicUser = { ...ana, status: 'online', email: null };
    expect(sameProfile(ana, again)).toBe(true);
  });

  it('changes with anything visible', () => {
    expect(sameProfile(ana, { ...ana, displayName: 'Ana B' })).toBe(false);
    expect(sameProfile(ana, { ...ana, avatarUrl: 'https://x/a.png' })).toBe(false);
    expect(sameProfile(ana, { ...ana, bannerUrl: 'https://x/b.png' })).toBe(false);
    expect(sameProfile(ana, { ...ana, bio: 'Hola' })).toBe(false);
    expect(sameProfile(ana, { ...ana, accentColor: 0xff0000 })).toBe(false);
    expect(sameProfile(ana, { ...ana, flags: '8' })).toBe(false);
  });
});

describe('the BOT tag on a user (0.0.25, docs/03)', () => {
  const helper: PublicUser = { ...ana, id: '2', username: 'helper', bot: true };

  it('a bot’s profile keeps it; a person’s profile has no key at all', () => {
    expect(profileOf(helper).bot).toBe(true);
    expect(profileOf(ana)).not.toHaveProperty('bot');
    expect(publicProfileSchema.strict().parse(profileOf(helper))).toEqual(profileOf(helper));
  });

  it('a copy without it (an older gateway) and a fresh one with it are not the same profile', () => {
    const { bot: _bot, ...withoutTag } = helper;
    expect(sameProfile(withoutTag, helper)).toBe(false);
    expect(sameProfile(helper, { ...helper })).toBe(true);
  });

  it('a payload from before 0.0.25 still parses, without the tag', () => {
    const { bot: _bot, ...old } = helper;
    expect(publicProfileSchema.parse(old)).not.toHaveProperty('bot');
  });
});

describe('the 0.0.28 profile (P2, P4, P5)', () => {
  const full: PublicUser = {
    ...ana,
    pronouns: 'she/her',
    profileColors: [0xff0000, 0x0000ff],
    profileLinks: [{ url: 'https://ana.dev', label: 'Web' }],
  };

  it('travels in the profile, compared by value', () => {
    const profile = profileOf(full);
    expect(profile.pronouns).toBe('she/her');
    expect(publicProfileSchema.strict().parse(profile)).toEqual(profile);
    // Two copies with equal arrays are the same profile; another colour or link isn't.
    expect(sameProfile(full, structuredClone(full))).toBe(true);
    expect(sameProfile(full, { ...full, profileColors: [0xff0000, 0x00ff00] })).toBe(false);
    expect(sameProfile(full, { ...full, profileLinks: [] })).toBe(false);
    expect(sameProfile(full, { ...full, pronouns: 'they/them' })).toBe(false);
  });

  it('a copy from before 0.0.28 still reads, without them', () => {
    const old = publicUserSchema.parse(ana);
    expect(old.pronouns).toBeUndefined();
    expect(profileOf(old)).not.toHaveProperty('pronouns');
  });

  it('the custom status is never part of the profile', () => {
    const withStatus: PublicUser = {
      ...full,
      customStatus: { text: 'Busy', emoji: null, expiresAt: null },
    };
    expect(profileOf(withStatus)).not.toHaveProperty('customStatus');
  });

  it('pronouns: one line, up to 40', () => {
    expect(pronounsSchema.parse('  they/them ')).toBe('they/them');
    expect(pronounsSchema.safeParse('a'.repeat(PRONOUNS_MAX_LENGTH)).success).toBe(true);
    expect(pronounsSchema.safeParse('a'.repeat(PRONOUNS_MAX_LENGTH + 1)).success).toBe(false);
    expect(pronounsSchema.safeParse('she\nher').success).toBe(false);
  });

  it('colours: exactly two RGB integers', () => {
    expect(profileColorsSchema.safeParse([0, 0xffffff]).success).toBe(true);
    expect(profileColorsSchema.safeParse([0]).success).toBe(false);
    expect(profileColorsSchema.safeParse([0, 0, 0]).success).toBe(false);
    expect(profileColorsSchema.safeParse([0, 0x1000000]).success).toBe(false);
    expect(profileColorsSchema.safeParse([0, 1.5]).success).toBe(false);
  });

  it('links: up to three, https with a real domain, up to 256, label up to 32', () => {
    const ok = profileLinksInputSchema.parse([
      { url: 'https://ana.dev' },
      { url: 'https://github.com/ana', label: '' },
      { url: 'https://twitch.tv/ana', label: ' Streams ' },
    ]);
    expect(ok.map((link) => link.label)).toEqual([null, null, 'Streams']);
    const one = (link: unknown) => profileLinksInputSchema.safeParse([link]).success;
    expect(one({ url: 'http://ana.dev' })).toBe(false);
    expect(one({ url: 'javascript:alert(1)' })).toBe(false);
    expect(one({ url: 'https://localhost/x' })).toBe(false);
    expect(one({ url: 'https://user:pass@ana.dev' })).toBe(false);
    expect(one({ url: `https://ana.dev/${'a'.repeat(241)}` })).toBe(false);
    expect(one({ url: 'https://ana.dev', label: 'a'.repeat(33) })).toBe(false);
    expect(
      profileLinksInputSchema.safeParse(Array(4).fill({ url: 'https://ana.dev' })).success,
    ).toBe(false);
  });
});

describe('the 0.0.28 settings (R1, R2, R6, R5)', () => {
  it('an API from before 0.0.28 doesn’t send them: they read as the columns’ defaults', () => {
    const old = {
      userId: '1',
      theme: 'dark',
      density: 'cozy',
      locale: null,
      inputDeviceId: null,
      outputDeviceId: null,
      inputVolume: 100,
      outputVolume: 100,
      pttEnabled: false,
      pttKeybind: null,
      noiseSuppression: true,
      developerMode: false,
      showActivity: true,
      directMessagesFrom: 'everyone',
      themePreset: null,
      themeId: null,
      uiAccent: null,
      fontScale: 100,
      cornerRadius: 100,
    };
    expect(userSettingsSchema.parse(old)).toMatchObject({
      friendRequestsFrom: 'everyone',
      messageRequests: true,
      presenceAudience: 'everyone',
      showMutuals: true,
    });
  });
});

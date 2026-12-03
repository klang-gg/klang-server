import { afterEach, describe, expect, it } from 'vitest';

import {
  SCREEN_SHARE_QUALITIES,
  FREE_ENTITLEMENTS,
  pickScreenShareQuality,
  getEntitlements,
  unlockedBy,
  effectiveTier,
  applySelfEntitlements,
  selfEntitlements,
} from './entitlements.js';

const MB = 1024 * 1024;

describe('getEntitlements', () => {
  it('without a server or plan, the free tier of docs/06', () => {
    expect(getEntitlements()).toEqual(FREE_ENTITLEMENTS);
    expect(getEntitlements().maxUploadBytes).toBe(25 * MB);
    expect(getEntitlements().maxStorageBytes).toBe(2 * 1024 * MB);
  });

  it('the place part comes from the server; yours, from the best of both', () => {
    const tier1ConPro = getEntitlements({ tier: 1 }, 'pro');
    expect(tier1ConPro.maxVoiceBitrate).toBe(256_000);
    expect(tier1ConPro.maxSimultaneousStreams).toBe(5);
    expect(tier1ConPro.maxUploadBytes).toBe(500 * MB);
    expect(tier1ConPro.maxScreenShareQuality).toEqual({ width: 2560, height: 1440, fps: 60 });

    const tier2Gratis = getEntitlements({ tier: 2 }, 'free');
    expect(tier2Gratis.maxUploadBytes).toBe(250 * MB);
    expect(tier2Gratis.maxChannels).toBe(500);
    expect(tier2Gratis.customInvite).toBe(true);
    // Storage is only yours: a paid server doesn't raise it for you.
    expect(tier2Gratis.maxStorageBytes).toBe(2 * 1024 * MB);
    expect(tier2Gratis.animatedProfile).toBe(false);
    expect(tier2Gratis.guildBanner).toBe(true);

    const plusInADm = getEntitlements(null, 'plus');
    expect(plusInADm.maxVoiceBitrate).toBe(128_000);
    expect(plusInADm.maxUploadBytes).toBe(100 * MB);
    expect(plusInADm.profileBadge).toBe(true);
  });

  it('own themes are for Plus and Pro, and no server gives them (docs/06, themes)', () => {
    expect(getEntitlements().customThemes).toBe(false);
    expect(getEntitlements().maxCustomThemes).toBe(0);
    expect(getEntitlements().publishThemes).toBe(false);
    expect(getEntitlements({ tier: 2 }, 'free').customThemes).toBe(false);
    expect(getEntitlements(null, 'plus')).toMatchObject({
      customThemes: true,
      maxCustomThemes: 10,
      publishThemes: true,
    });
    expect(getEntitlements({ tier: 1 }, 'pro')).toMatchObject({
      customThemes: true,
      maxCustomThemes: 50,
      publishThemes: true,
    });
  });

  it('the server banner is from Tier 1 on, and nobody plan gives it', () => {
    expect(getEntitlements({ tier: 0 }, 'pro').guildBanner).toBe(false);
    expect(getEntitlements({ tier: 1 }).guildBanner).toBe(true);
    expect(getEntitlements({ tier: 1 }).animatedGuildIcon).toBe(true);
    const now = Date.UTC(2026, 9, 9);
    expect(
      getEntitlements({ tier: 1, tierExpiresAt: new Date(now - 1) }, 'free', now).guildBanner,
    ).toBe(false);
  });

  it('server emojis: 25, 50 with Tier 1 and 100 with Tier 2, and no plan raises them', () => {
    expect(getEntitlements(null).maxEmojis).toBe(25);
    expect(getEntitlements({ tier: 0 }, 'pro').maxEmojis).toBe(25);
    expect(getEntitlements({ tier: 1 }).maxEmojis).toBe(50);
    expect(getEntitlements({ tier: 2 }, 'free').maxEmojis).toBe(100);
    // An expired tier goes back to the free cap (the extra ones stay, docs/06).
    const now = Date.UTC(2026, 9, 11);
    expect(
      getEntitlements({ tier: 2, tierExpiresAt: new Date(now - 1) }, 'free', now).maxEmojis,
    ).toBe(25);
  });

  it('server stickers: 5, 15 with Tier 1 and 30 with Tier 2, and no plan raises them', () => {
    expect(getEntitlements(null).maxStickers).toBe(5);
    expect(getEntitlements({ tier: 0 }, 'pro').maxStickers).toBe(5);
    expect(getEntitlements({ tier: 1 }).maxStickers).toBe(15);
    expect(getEntitlements({ tier: 2 }, 'free').maxStickers).toBe(30);
    // An expired tier goes back to the free cap (the extra ones stay, docs/06).
    const now = Date.UTC(2026, 9, 24);
    expect(
      getEntitlements({ tier: 2, tierExpiresAt: new Date(now - 1) }, 'free', now).maxStickers,
    ).toBe(5);
  });

  it('an expired tier is worth zero', () => {
    const now = Date.UTC(2026, 9, 9);
    expect(effectiveTier({ tier: 2, tierExpiresAt: new Date(now - 1) }, now)).toBe(0);
    expect(effectiveTier({ tier: 2, tierExpiresAt: new Date(now + 1) }, now)).toBe(2);
    expect(effectiveTier({ tier: 2, tierExpiresAt: null }, now)).toBe(2);
    expect(getEntitlements({ tier: 2, tierExpiresAt: new Date(now - 1) }, 'free', now)).toEqual(
      FREE_ENTITLEMENTS,
    );
  });

  it('an out-of-range tier is clamped', () => {
    expect(effectiveTier({ tier: 9 })).toBe(2);
    expect(effectiveTier({ tier: -3 })).toBe(0);
  });
});

describe('voice and screen share of each plan and each tier (24 October 2026)', () => {
  const P720_30 = { width: 1280, height: 720, fps: 30 };
  const P1080_60 = { width: 1920, height: 1080, fps: 60 };
  const P1440_60 = { width: 2560, height: 1440, fps: 60 };

  it('by tier, without a plan: 96, 128 and 256 kbps; 720p30, 1080p60 and 1440p60', () => {
    expect(getEntitlements({ tier: 0 })).toMatchObject({
      maxVoiceBitrate: 96_000,
      maxScreenShareQuality: P720_30,
    });
    expect(getEntitlements({ tier: 1 })).toMatchObject({
      maxVoiceBitrate: 128_000,
      maxScreenShareQuality: P1080_60,
    });
    expect(getEntitlements({ tier: 2 })).toMatchObject({
      maxVoiceBitrate: 256_000,
      maxScreenShareQuality: P1440_60,
    });
  });

  it('by plan, without a server (a DM or a group): the same with free, Plus and Pro', () => {
    expect(getEntitlements(null, 'free')).toMatchObject({
      maxVoiceBitrate: 96_000,
      maxScreenShareQuality: P720_30,
    });
    expect(getEntitlements(null, 'plus')).toMatchObject({
      maxVoiceBitrate: 128_000,
      maxScreenShareQuality: P1080_60,
    });
    expect(getEntitlements(null, 'pro')).toMatchObject({
      maxVoiceBitrate: 256_000,
      maxScreenShareQuality: P1440_60,
    });
  });

  it('the camera does not change: 720p30 free and with Plus, 1080p30 with Pro', () => {
    expect(getEntitlements(null, 'free').maxCameraQuality).toEqual(P720_30);
    expect(getEntitlements(null, 'plus').maxCameraQuality).toEqual(P720_30);
    expect(getEntitlements(null, 'pro').maxCameraQuality).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
    });
  });

  it('in a server, voice and screen share are the best between the tier and your plan', () => {
    for (const tier of [0, 1, 2]) {
      for (const plan of ['free', 'plus', 'pro'] as const) {
        const combined = getEntitlements({ tier }, plan);
        const fromTier = getEntitlements({ tier });
        const fromPlan = getEntitlements(null, plan);
        expect(combined.maxVoiceBitrate).toBe(
          Math.max(fromTier.maxVoiceBitrate, fromPlan.maxVoiceBitrate),
        );
        const best =
          fromTier.maxScreenShareQuality.height >= fromPlan.maxScreenShareQuality.height
            ? fromTier.maxScreenShareQuality
            : fromPlan.maxScreenShareQuality;
        expect(combined.maxScreenShareQuality).toEqual(best);
      }
    }
    // A Pro in a server without a tier sounds at 256; a free one in a Tier 2 one, too.
    expect(getEntitlements({ tier: 0 }, 'pro').maxVoiceBitrate).toBe(256_000);
    expect(getEntitlements({ tier: 2 }, 'free').maxVoiceBitrate).toBe(256_000);
    // Plus in a Tier 2: the server's, which is better.
    expect(getEntitlements({ tier: 2 }, 'plus')).toMatchObject({
      maxVoiceBitrate: 256_000,
      maxScreenShareQuality: P1440_60,
    });
  });
});

describe('screen share qualities', () => {
  it('shares with the chosen one if it fits and, if not, with the best that fits', () => {
    const free = getEntitlements().maxScreenShareQuality;
    expect(pickScreenShareQuality('1080p60', free)).toEqual({ width: 1280, height: 720, fps: 30 });
    const pro = getEntitlements(null, 'pro').maxScreenShareQuality;
    expect(pickScreenShareQuality('1080p30', pro).fps).toBe(30);
    expect(pickScreenShareQuality('1080p60', pro).fps).toBe(60);
    expect(pickScreenShareQuality('1440p60', pro)).toEqual({ width: 2560, height: 1440, fps: 60 });
    // Plus goes up to 1080p60: with 1440p60 chosen, the best it has.
    const plus = getEntitlements(null, 'plus').maxScreenShareQuality;
    expect(pickScreenShareQuality('1440p60', plus)).toEqual({ width: 1920, height: 1080, fps: 60 });
    expect(pickScreenShareQuality('1440p60', free)).toEqual({ width: 1280, height: 720, fps: 30 });
  });

  it('the four, from lowest to highest', () => {
    expect(SCREEN_SHARE_QUALITIES.map((c) => c.id)).toEqual([
      '720p30',
      '1080p30',
      '1080p60',
      '1440p60',
    ]);
  });

  it('says what unlocks it: 1080p with Plus or Tier 1; 1440p, with Pro or Tier 2', () => {
    expect(unlockedBy({ width: 2560, height: 1440, fps: 60 })).toEqual({
      plan: 'pro',
      tier: 2,
    });
    expect(unlockedBy({ width: 1920, height: 1080, fps: 60 })).toEqual({
      plan: 'plus',
      tier: 1,
    });
    expect(unlockedBy({ width: 1920, height: 1080, fps: 30 })).toEqual({
      plan: 'plus',
      tier: 1,
    });
  });
});

describe('a self-hosted install (Klang 0.0.30, docs/14)', () => {
  afterEach(() => {
    applySelfEntitlements(null);
  });

  it('everyone has Pro’s and the best tier’s, everywhere, without the subscriber badge', () => {
    const top = { ...getEntitlements({ tier: 2 }, 'pro'), profileBadge: false };
    applySelfEntitlements({});
    const everywhere = [
      getEntitlements(),
      getEntitlements(null, 'free'),
      getEntitlements({ tier: 0 }, 'free'),
      getEntitlements({ tier: 2, tierExpiresAt: '2000-01-01T00:00:00Z' }, 'plus'),
    ];
    for (const entitlements of everywhere) expect(entitlements).toEqual(top);
    expect(top.maxUploadBytes).toBe(500 * MB);
    expect(top.maxStorageBytes).toBe(100 * 1024 * MB);
    expect(top.maxScreenShareQuality).toEqual({ width: 2560, height: 1440, fps: 60 });
    expect(top.maxCameraQuality).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(top.maxEmojis).toBe(100);
    expect(top.customInvite).toBe(true);
    expect(top.customThemes).toBe(true);
  });

  it('the operator lowers what costs, and only lowers', () => {
    applySelfEntitlements({
      maxUploadBytes: 10 * MB,
      maxStorageBytes: 1024 * MB,
      maxScreenShareQuality: { width: 1280, height: 720, fps: 30 },
      maxCameraQuality: { width: 1280, height: 720, fps: 30 },
      maxVoiceBitrate: 64_000,
      maxSimultaneousStreams: 1,
    });
    const lowered = getEntitlements(null, 'pro');
    expect(lowered.maxUploadBytes).toBe(10 * MB);
    expect(lowered.maxStorageBytes).toBe(1024 * MB);
    expect(lowered.maxScreenShareQuality).toEqual({ width: 1280, height: 720, fps: 30 });
    expect(lowered.maxCameraQuality).toEqual({ width: 1280, height: 720, fps: 30 });
    expect(lowered.maxVoiceBitrate).toBe(64_000);
    expect(lowered.maxSimultaneousStreams).toBe(1);
    // What doesn't cost stays unlocked.
    expect(lowered.maxEmojis).toBe(100);
    expect(lowered.animatedProfile).toBe(true);

    expect(
      selfEntitlements({
        maxUploadBytes: 4096 * MB,
        maxScreenShareQuality: { width: 3840, height: 2160, fps: 60 },
      }),
    ).toEqual(selfEntitlements());
  });

  it('back to Cloud’s plans with null', () => {
    applySelfEntitlements({});
    applySelfEntitlements(null);
    expect(getEntitlements()).toEqual(FREE_ENTITLEMENTS);
  });
});

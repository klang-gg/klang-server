/**
 * What each plan allows (docs/06-monetizacion.md).
 *
 * **Every** limit check goes through here: never a loose `if (plan === 'pro')` around the
 * code, because the day the plans change there'd be no way to find them all. The server
 * enforces them (LiveKit grants, validations); the client only uses them to paint and to
 * configure what it publishes.
 *
 * Two things count at once: the tier of the server you're in (the community pays for it)
 * and your individual plan. What belongs to the place (screen shares per channel, channels,
 * emojis) comes from the server; what's yours (what you upload, your voice bitrate, your
 * screen share quality, your profile) is the best of the two.
 */

export interface VideoQuality {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

/** Without an individual subscription row, or without perks, it's `free`. */
export type IndividualPlan = 'free' | 'plus' | 'pro';

export interface Entitlements {
  /**
   * Maximum bitrate of your microphone, in bits per second: the best between the server and
   * your plan, like the screen share (decision of 24 October 2026). What's encoded is your
   * voice: a Pro sounds at 256 kbps also in a server without a tier and in a DM or a group.
   */
  readonly maxVoiceBitrate: number;
  /** Your screen share: the best between the server and your plan. */
  readonly maxScreenShareQuality: VideoQuality;
  readonly maxCameraQuality: VideoQuality;
  /** Simultaneous screen shares in the same voice channel. From the server. */
  readonly maxSimultaneousStreams: number;
  /** The most a file you upload can weigh. */
  readonly maxUploadBytes: number;
  /** The most all your attachments can add up to. It only depends on your plan. */
  readonly maxStorageBytes: number;
  /** Channels (of every type) per server. From the server. */
  readonly maxChannels: number;
  /**
   * Animated avatar and banner on your profile. The static banner is for any registered
   * account: it doesn't depend on the plan.
   */
  readonly animatedProfile: boolean;
  /**
   * The two-colour profile theme (Klang 0.0.28, P4): setting or changing it. Removing it is always
   * allowed, and it stays if the plan ends (docs/07, Q2).
   */
  readonly profileColors: boolean;
  /** Animated server icon (and its banner, if it moves). */
  readonly animatedGuildIcon: boolean;
  /**
   * The server banner, static or animated. Without a tier it isn't uploaded, and if the
   * server drops a tier it stops showing, but it isn't deleted (docs/06: "don't delete anything").
   */
  readonly guildBanner: boolean;
  /** Invite link with its own name. */
  readonly customInvite: boolean;
  /**
   * How many custom emojis the server can have (docs/06, emojis). From the server: 25
   * without a tier, 50 with Tier 1 and 100 with Tier 2. On dropping a tier none is deleted
   * and all keep working; only no more are uploaded until it's below.
   */
  readonly maxEmojis: number;
  /**
   * How many custom stickers the server can have (docs/06, stickers): 5 without a tier,
   * 15 with Tier 1 and 30 with Tier 2. Like emojis: on dropping a tier none is deleted and
   * all keep working; only no more are uploaded until it's below.
   */
  readonly maxStickers: number;
  /**
   * How many ticket panels the server can have (docs/06, tickets): 1 without a tier, 3
   * with Tier 1 and 10 with Tier 2. Tickets themselves are free (with their caps, docs/02).
   * On dropping a tier the existing ones keep opening tickets; only no more are published.
   */
  readonly maxTicketPanels: number;
  /** Subscriber badge on the profile. */
  readonly profileBadge: boolean;
  /**
   * Creating and editing your own themes with every colour, gradient and background image
   * (docs/06, themes). Installing other people's, ours, the accent, the font and the
   * corners are free and don't go through here.
   */
  readonly customThemes: boolean;
  /** How many own themes at most. On losing the plan none is deleted. */
  readonly maxCustomThemes: number;
  /** Publishing an own theme for others to install. */
  readonly publishThemes: boolean;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

const P720_30: VideoQuality = { width: 1280, height: 720, fps: 30 };
const P1080_30: VideoQuality = { width: 1920, height: 1080, fps: 30 };
const P1080_60: VideoQuality = { width: 1920, height: 1080, fps: 60 };
const P1440_60: VideoQuality = { width: 2560, height: 1440, fps: 60 };

/**
 * Voice bitrate, like Discord (decision of 24 October 2026): 96 kbps in a server without
 * boosts, 128 with level 1 and 256 with level 2. The same with the plans: free 96, Plus 128
 * and Pro 256.
 */
const VOICE_FREE = 96_000;
const VOICE_PLUS = 128_000;
const VOICE_PRO = 256_000;

export const FREE_ENTITLEMENTS: Entitlements = {
  maxVoiceBitrate: VOICE_FREE,
  maxScreenShareQuality: P720_30,
  maxCameraQuality: P720_30,
  maxSimultaneousStreams: 2,
  maxUploadBytes: 25 * MB,
  maxStorageBytes: 2 * GB,
  // The usual cap against abuse, not a commercial limit: docs/06 doesn't limit channels on
  // free. Tier 1 stays at the same number and Tier 2 raises it.
  maxChannels: 200,
  animatedProfile: false,
  profileColors: false,
  animatedGuildIcon: false,
  guildBanner: false,
  customInvite: false,
  maxEmojis: 25,
  maxStickers: 5,
  maxTicketPanels: 1,
  profileBadge: false,
  customThemes: false,
  maxCustomThemes: 0,
  publishThemes: false,
};

/** By server tier: 0 is free, 1 and 2 the paid ones (docs/06). */
const BY_TIER: readonly Entitlements[] = [
  FREE_ENTITLEMENTS,
  {
    ...FREE_ENTITLEMENTS,
    maxVoiceBitrate: VOICE_PLUS,
    maxScreenShareQuality: P1080_60,
    maxSimultaneousStreams: 5,
    maxUploadBytes: 100 * MB,
    maxChannels: 200,
    animatedGuildIcon: true,
    guildBanner: true,
    maxEmojis: 50,
    maxStickers: 15,
    maxTicketPanels: 3,
  },
  {
    ...FREE_ENTITLEMENTS,
    maxVoiceBitrate: VOICE_PRO,
    maxScreenShareQuality: P1440_60,
    maxCameraQuality: P1080_30,
    maxSimultaneousStreams: 10,
    maxUploadBytes: 250 * MB,
    maxChannels: 500,
    animatedGuildIcon: true,
    guildBanner: true,
    customInvite: true,
    maxEmojis: 100,
    maxStickers: 30,
    maxTicketPanels: 10,
  },
];

/** What the individual plan adds, on top of what the server gives. */
interface PlanPerks {
  /**
   * Until 0.0.17 voice only came from the server's tier and the plan didn't raise it (not
   * even in a DM or a group, which have no tier), although docs/06 promised it.
   */
  readonly maxVoiceBitrate: number;
  readonly maxScreenShareQuality: VideoQuality;
  /**
   * The camera only exists in DMs and groups (docs/00), which have no tier: the plan decides
   * it. Pro raises it to 1080p at 30 fps (decision of 24 October 2026); Plus and free, 720p.
   */
  readonly maxCameraQuality: VideoQuality;
  readonly maxUploadBytes: number;
  readonly maxStorageBytes: number;
  readonly animatedProfile: boolean;
  readonly profileColors: boolean;
  readonly profileBadge: boolean;
  readonly customThemes: boolean;
  readonly maxCustomThemes: number;
  readonly publishThemes: boolean;
}

const BY_PLAN: Record<IndividualPlan, PlanPerks> = {
  free: {
    maxVoiceBitrate: VOICE_FREE,
    maxScreenShareQuality: P720_30,
    maxCameraQuality: P720_30,
    maxUploadBytes: 25 * MB,
    maxStorageBytes: 2 * GB,
    animatedProfile: false,
    profileColors: false,
    profileBadge: false,
    customThemes: false,
    maxCustomThemes: 0,
    publishThemes: false,
  },
  plus: {
    maxVoiceBitrate: VOICE_PLUS,
    maxScreenShareQuality: P1080_60,
    maxCameraQuality: P720_30,
    maxUploadBytes: 100 * MB,
    maxStorageBytes: 25 * GB,
    animatedProfile: true,
    profileColors: true,
    profileBadge: true,
    customThemes: true,
    maxCustomThemes: 10,
    publishThemes: true,
  },
  pro: {
    maxVoiceBitrate: VOICE_PRO,
    maxScreenShareQuality: P1440_60,
    maxCameraQuality: P1080_30,
    maxUploadBytes: 500 * MB,
    maxStorageBytes: 100 * GB,
    animatedProfile: true,
    profileColors: true,
    profileBadge: true,
    customThemes: true,
    maxCustomThemes: 50,
    publishThemes: true,
  },
};

/** A server's tier that takes into account when it expires (`guilds.tier_expires_at`). */
export interface ServerTier {
  readonly tier: number;
  readonly tierExpiresAt?: string | Date | null;
}

/** The tier that counts now: the stored one, unless it has already expired. */
export function effectiveTier(guild: ServerTier | null | undefined, now = Date.now()): number {
  if (!guild) return 0;
  const expiresAt = guild.tierExpiresAt == null ? null : new Date(guild.tierExpiresAt).getTime();
  if (expiresAt !== null && expiresAt <= now) return 0;
  return Math.max(0, Math.min(BY_TIER.length - 1, Math.trunc(guild.tier)));
}

function bestQuality(a: VideoQuality, b: VideoQuality): VideoQuality {
  if (a.height !== b.height) return a.height > b.height ? a : b;
  return a.fps >= b.fps ? a : b;
}

// --- A self-hosted install (Klang 0.0.30, docs/14) ---

/**
 * What the operator of a self install can lower (docs/14, A3): what costs bandwidth or storage.
 * Each one that's missing stays at the top: Pro's, or the best tier's.
 */
export interface SelfLimits {
  readonly maxUploadBytes?: number | undefined;
  readonly maxStorageBytes?: number | undefined;
  readonly maxScreenShareQuality?: VideoQuality | undefined;
  readonly maxCameraQuality?: VideoQuality | undefined;
  readonly maxVoiceBitrate?: number | undefined;
  readonly maxSimultaneousStreams?: number | undefined;
}

function lowered(top: VideoQuality, wanted: VideoQuality | undefined): VideoQuality {
  return wanted !== undefined && qualityFits(wanted, top) ? wanted : top;
}

/**
 * Everyone's in a self install, where nothing is sold: Pro's for every person and the best
 * tier's for every server, in every place, with what the operator lowered. Only lowered: a
 * value above the top stays at the top. Without the subscriber badge, which says someone pays.
 */
export function selfEntitlements(limits: SelfLimits = {}): Entitlements {
  const top = topEntitlements();
  return {
    ...top,
    maxVoiceBitrate: Math.min(top.maxVoiceBitrate, limits.maxVoiceBitrate ?? Infinity),
    maxScreenShareQuality: lowered(top.maxScreenShareQuality, limits.maxScreenShareQuality),
    maxCameraQuality: lowered(top.maxCameraQuality, limits.maxCameraQuality),
    maxSimultaneousStreams: Math.min(
      top.maxSimultaneousStreams,
      limits.maxSimultaneousStreams ?? Infinity,
    ),
    maxUploadBytes: Math.min(top.maxUploadBytes, limits.maxUploadBytes ?? Infinity),
    maxStorageBytes: Math.min(top.maxStorageBytes, limits.maxStorageBytes ?? Infinity),
    profileBadge: false,
  };
}

/**
 * The plans that apply in this process. Null, Klang Cloud's: the tier and the plan decide. Set
 * once, from the edition: by the API on starting (`KLANG_EDITION=self`) and by the web on the
 * `READY` (`instance.limits`). This is the **only** place a self install differs: every check
 * still goes through `getEntitlements`, which then answers the same for everyone.
 */
let unlocked: Entitlements | null = null;

/** `null` goes back to Cloud's plans (the tests, and a web that signs into another instance). */
export function applySelfEntitlements(limits: SelfLimits | null): void {
  unlocked = limits === null ? null : selfEntitlements(limits);
}

/**
 * What applies to someone in a place. Without a server (a DM, a group), the server part is
 * the free plan's and only your plan counts. In a self install, the same for everyone
 * (`applySelfEntitlements`).
 */
export function getEntitlements(
  guild?: ServerTier | null,
  plan: IndividualPlan = 'free',
  now = Date.now(),
): Entitlements {
  if (unlocked !== null) return unlocked;
  return cloudEntitlements(guild, plan, now);
}

/** The best of everything Klang Cloud sells: the best tier and Pro. */
function topEntitlements(): Entitlements {
  return cloudEntitlements({ tier: BY_TIER.length - 1 }, 'pro', 0);
}

function cloudEntitlements(
  guild: ServerTier | null | undefined,
  plan: IndividualPlan,
  now: number,
): Entitlements {
  const place = BY_TIER[effectiveTier(guild, now)] ?? FREE_ENTITLEMENTS;
  const mine = BY_PLAN[plan];
  return {
    ...place,
    maxVoiceBitrate: Math.max(place.maxVoiceBitrate, mine.maxVoiceBitrate),
    maxScreenShareQuality: bestQuality(place.maxScreenShareQuality, mine.maxScreenShareQuality),
    maxCameraQuality: bestQuality(place.maxCameraQuality, mine.maxCameraQuality),
    maxUploadBytes: Math.max(place.maxUploadBytes, mine.maxUploadBytes),
    maxStorageBytes: mine.maxStorageBytes,
    animatedProfile: mine.animatedProfile,
    profileColors: mine.profileColors,
    profileBadge: mine.profileBadge,
    customThemes: mine.customThemes,
    maxCustomThemes: mine.maxCustomThemes,
    publishThemes: mine.publishThemes,
  };
}

/** The screen share qualities that can be picked when sharing, from lowest to highest. */
export const SCREEN_SHARE_QUALITIES = [
  { id: '720p30', label: '720p a 30 fps', quality: P720_30 },
  { id: '1080p30', label: '1080p a 30 fps', quality: P1080_30 },
  { id: '1080p60', label: '1080p a 60 fps', quality: P1080_60 },
  { id: '1440p60', label: '1440p a 60 fps', quality: P1440_60 },
] as const;
export type QualityId = (typeof SCREEN_SHARE_QUALITIES)[number]['id'];

/** Whether a quality fits within a maximum (resolution and frames). */
export function qualityFits(quality: VideoQuality, max: VideoQuality): boolean {
  return quality.height <= max.height && quality.fps <= max.fps;
}

/**
 * The quality it's shared with: the chosen one if the plan allows it and, if not, the best
 * one it allows.
 */
export function pickScreenShareQuality(chosen: QualityId, max: VideoQuality): VideoQuality {
  const allowed = SCREEN_SHARE_QUALITIES.filter((c) => qualityFits(c.quality, max));
  const found = allowed.find((c) => c.id === chosen);
  return (found ?? allowed.at(-1) ?? SCREEN_SHARE_QUALITIES[0]).quality;
}

/**
 * With which individual plan and which server tier a quality is unlocked: 1080p (at 30 or
 * 60 fps) with Plus or Tier 1; anything above 1080p, with Pro or Tier 2.
 */
export function unlockedBy(quality: VideoQuality): {
  readonly plan: Exclude<IndividualPlan, 'free'>;
  readonly tier: 1 | 2;
} {
  return quality.height > 1080 ? { plan: 'pro', tier: 2 } : { plan: 'plus', tier: 1 };
}

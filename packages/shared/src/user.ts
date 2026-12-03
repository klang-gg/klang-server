/**
 * Profile and settings schemas, shared by client and server.
 * The limits come from `docs/02-modelo-de-datos.md` and `docs/00-alcance.md`.
 */
import { z } from 'zod';

import { whoCanDmSchema } from './direct-messages.js';
import { friendRequestsFromSchema } from './friend-requests.js';
import { languageSchema } from './languages.js';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationPreferencesPatchSchema,
  notificationPreferencesSchema,
} from './notification-preferences.js';
import { presenceAudienceSchema } from './presence-audience.js';
import { isValidPttKeybind } from './push-to-talk.js';
import { radiusScaleSchema, textScaleSchema, klangThemeIdSchema } from './themes.js';
import { usernameSchema } from './username.js';

export const DISPLAY_NAME_MAX_LENGTH = 32;
export const BIO_MAX_LENGTH = 190;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

/** Free, in any language. */
export const displayNameSchema = z
  .string()
  .trim()
  .min(1, { message: 'Enter a name.' })
  .max(DISPLAY_NAME_MAX_LENGTH, {
    message: `The name can’t be longer than ${String(DISPLAY_NAME_MAX_LENGTH)} characters.`,
  });

export const bioSchema = z
  .string()
  .trim()
  .max(BIO_MAX_LENGTH, {
    message: `The bio can’t be longer than ${String(BIO_MAX_LENGTH)} characters.`,
  });

/** Accent colour as a 24-bit RGB integer. */
export const accentColorSchema = z.int().min(0).max(0xffffff);

// --- More profile (Klang 0.0.28; docs/02, "Perfil y privacidad") ---

/** Pronouns (P2): free text, one line, global (not per server). */
export const PRONOUNS_MAX_LENGTH = 40;
export const pronounsSchema = z
  .string()
  .trim()
  .max(PRONOUNS_MAX_LENGTH, {
    message: `Pronouns can’t be longer than ${String(PRONOUNS_MAX_LENGTH)} characters.`,
  })
  .refine((text) => !/[\r\n]/.test(text), { message: 'Pronouns are a single line of text.' });

/**
 * The two-colour profile theme (P4): primary and secondary, top to bottom, 24-bit RGB integers.
 * Setting or changing it needs Plus or Pro (the API checks it, docs/15); removing it, never.
 */
export const profileColorsSchema = z.tuple([accentColorSchema, accentColorSchema]);
export type ProfileColors = z.infer<typeof profileColorsSchema>;

/** The links on a profile (P5): up to three, `https` only. */
export const PROFILE_LINKS_MAX = 3;
export const PROFILE_LINK_URL_MAX_LENGTH = 256;
export const PROFILE_LINK_LABEL_MAX_LENGTH = 32;

/**
 * One link, as written (`PATCH /users/@me`): an `https` URL with a real domain and without a user
 * or password (never `javascript:` or a bare `localhost`), and an optional label, one line. An
 * empty label is no label. Opened with the usual external link warning (docs/09).
 */
export const profileLinkInputSchema = z.object({
  url: z
    .string()
    .trim()
    .max(PROFILE_LINK_URL_MAX_LENGTH)
    .pipe(z.url({ protocol: /^https$/, hostname: z.regexes.domain }))
    .refine((url) => !/^https:\/\/[^/?#]*@/i.test(url), {
      message: 'A link can’t carry a user or a password.',
    }),
  label: z
    .string()
    .trim()
    .max(PROFILE_LINK_LABEL_MAX_LENGTH)
    .refine((text) => !/[\r\n]/.test(text), { message: 'A label is a single line of text.' })
    .nullable()
    .optional()
    .transform((label) => (label === undefined || label === null || label === '' ? null : label)),
});
export const profileLinksInputSchema = z.array(profileLinkInputSchema).max(PROFILE_LINKS_MAX);

/** One link as it travels (already validated when it was saved). */
export const profileLinkSchema = z.object({ url: z.string(), label: z.string().nullable() });
export type ProfileLink = z.infer<typeof profileLinkSchema>;

/**
 * The two colours as stored (`users.profile_colors`, an `integer[]`) to what travels: the pair,
 * or null if there's none (or the column holds anything that isn't two RGB colours).
 */
export function storedProfileColors(
  value: readonly number[] | null | undefined,
): ProfileColors | null {
  const parsed = profileColorsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The links as stored (`users.profile_links`, jsonb) to what travels: always a list. */
export function storedProfileLinks(
  value: readonly ProfileLink[] | null | undefined,
): ProfileLink[] {
  const parsed = storedLinksSchema.safeParse(value);
  return parsed.success ? parsed.data.slice(0, PROFILE_LINKS_MAX) : [];
}

const storedLinksSchema = z.array(
  z.object({
    url: z.string(),
    label: z
      .string()
      .nullish()
      .transform((label) => label ?? null),
  }),
);

/** The custom status's text (P1): one line, up to 128. */
export const CUSTOM_STATUS_TEXT_MAX_LENGTH = 128;

/**
 * The custom status's emoji: a Unicode one (`name` is the emoji itself) or a server one (`id`,
 * with its `name` and whether it moves). Stored as is in `users.custom_status_emoji`.
 */
export const customStatusEmojiSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  animated: z.boolean().optional(),
});
export type CustomStatusEmoji = z.infer<typeof customStatusEmojiSchema>;

/**
 * A custom status as it travels (P1): in `PRESENCE_UPDATE`, in the `READY` (`customStatuses`,
 * and yours in `user.customStatus`) and in a members page. At least a text or an emoji.
 * `expiresAt`, ISO, or null: it doesn't expire. A client hides it at that time even if the event
 * that removes it arrives late (`liveCustomStatus`, custom-status.ts).
 */
export const customStatusSchema = z.object({
  text: z.string().nullable(),
  emoji: customStatusEmojiSchema.nullable(),
  expiresAt: z.string().nullable(),
});
export type CustomStatus = z.infer<typeof customStatusSchema>;

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, {
    message: `The password needs at least ${String(PASSWORD_MIN_LENGTH)} characters.`,
  })
  .max(PASSWORD_MAX_LENGTH);

export const themeSchema = z.enum(['dark', 'light', 'system']);

/** Density of the message list (docs/08-diseno.md). */
export const densitySchema = z.enum(['cozy', 'compact']);

/** The user's preference. The real, computed presence lives only in Valkey. */
/**
 * The status the person **chooses**. It lives in Postgres and survives closing the app.
 */
export const userStatusSchema = z.enum(['online', 'idle', 'dnd', 'invisible']);

/**
 * The status everyone else **sees**: the chosen one while there's a live session, and
 * `offline` as soon as the last one closes. Whoever goes invisible shows as offline, which
 * is exactly what they ask for by choosing it.
 */
export const presenceStatusSchema = z.enum(['online', 'idle', 'dnd', 'invisible', 'offline']);

/** The largest signed `bigint`: what fits in the id columns. */
const MAX_SNOWFLAKE = 9_223_372_036_854_775_807n;

/** A snowflake always travels as a string in JSON (docs/02-modelo-de-datos.md). */
export const snowflakeSchema = z
  .string()
  .regex(/^\d{1,20}$/, { message: 'Invalid ID.' })
  // It fits in a Postgres bigint. Without this, an id of twenty nines reached the database
  // and came back as a 500 instead of what it is: a malformed request.
  // (Zod keeps going with the refine even if the regex fails: hence the repetition.)
  .refine((id) => /^\d{1,20}$/.test(id) && BigInt(id) <= MAX_SNOWFLAKE, {
    message: 'Invalid ID.',
  });

/**
 * The language the account has chosen, one of ours (languages.ts), or `null`: "like the
 * device", which is what whoever hasn't chosen has (docs/02).
 */
export const localeSchema = languageSchema.nullable();

export const updateProfileSchema = z
  .object({
    displayName: displayNameSchema,
    bio: bioSchema.nullable(),
    accentColor: accentColorSchema.nullable(),
    /**
     * Klang 0.0.28 (docs/02, "Perfil y privacidad"): pronouns (P2; empty is none), the
     * two-colour theme (P4: setting or changing it needs Plus or Pro, the API checks it; null
     * removes it, always) and the links (P5: the whole list, `[]` removes them).
     */
    pronouns: pronounsSchema
      .nullable()
      .transform((text) => (text === null || text === '' ? null : text)),
    profileColors: profileColorsSchema.nullable(),
    profileLinks: profileLinksInputSchema,
  })
  .partial();

export const updateSettingsSchema = z
  .object({
    theme: themeSchema,
    density: densitySchema,
    locale: localeSchema,
    // Voice. The devices are `enumerateDevices` ids: opaque, they're only stored.
    inputDeviceId: z.string().max(256).nullable(),
    outputDeviceId: z.string().max(256).nullable(),
    /** In %: 100 is as is, 200 double. */
    inputVolume: z.number().int().min(0).max(200),
    outputVolume: z.number().int().min(0).max(200),
    pttEnabled: z.boolean(),
    /**
     * The key's `KeyboardEvent.code` ("KeyV", "Space"…) or an allowed mouse button
     * ("Mouse4"): push-to-talk.ts.
     */
    pttKeybind: z
      .string()
      .max(32)
      .refine(isValidPttKeybind, { message: 'That mouse button can’t be used to talk.' })
      .nullable(),
    noiseSuppression: z.boolean(),
    /** Privacy › "Show what you’re playing" (docs/02, games). */
    showActivity: z.boolean(),
    /** Privacy › "Show what you’ve played" (docs/02, `user_recent_games`). */
    showRecentGames: z.boolean(),
    /** Privacy › "Show me in server insights" (docs/02, stats). */
    showInServerStats: z.boolean(),
    /** Privacy › "Who can send you direct messages" (docs/02). */
    directMessagesFrom: whoCanDmSchema,
    /**
     * Klang 0.0.28 (docs/02, "Perfil y privacidad"): Privacy › "Who can send you friend
     * requests" (R1), "Message requests" (R2), "Who can see your status" (R6) and "Show mutual
     * servers and friends on my profile" (R5).
     */
    friendRequestsFrom: friendRequestsFromSchema,
    messageRequests: z.boolean(),
    presenceAudience: presenceAudienceSchema,
    showMutuals: z.boolean(),
    /**
     * Notifications (the desktop's system notifications): only the keys that change; the
     * API merges them with the ones already there (notification-preferences.ts).
     */
    notificationPreferences: notificationPreferencesPatchSchema,
    // Appearance (docs/02, themes). One of our themes or one of yours or installed, never
    // both: setting one removes the other (the API does it). Both null, Klang's (`theme`).
    themePreset: klangThemeIdSchema.nullable(),
    themeId: snowflakeSchema.nullable(),
    /** Your accent colour on top of the theme's (free), or null: the theme's. */
    uiAccent: accentColorSchema.nullable(),
    /** Font size, in %. */
    fontScale: textScaleSchema,
    /** Corner radius, in %. */
    cornerRadius: radiusScaleSchema,
  })
  .partial();

/** Promoting an anonymous account to a registered one, on the same row. */
export const claimAccountSchema = z.object({
  email: z.email({ message: 'That email address doesn’t look right.' }),
  password: passwordSchema,
  username: usernameSchema,
  displayName: displayNameSchema,
});

/** GIF only with a plan that allows animated images (docs/06); the API decides. */
export const avatarFormatSchema = z.enum(['png', 'jpeg', 'webp', 'gif']);

/**
 * The most an avatar or an icon (a group's, a server's) can weigh: 8 MiB. It isn't the
 * plan's attachment limit (docs/06): there's no reason to accept more for a small picture.
 */
export const MAX_AVATAR_BYTES = 8 * 1024 * 1024;

/**
 * Requesting an avatar or icon upload. The size is requested too and goes signed in the URL
 * (`content-length`), like a banner's (docs/09, uploads): storage rejects any other, so
 * more than declared can't be uploaded even if it's never confirmed.
 */
export const createAvatarUploadSchema = z.object({
  format: avatarFormatSchema,
  size: z.number().int().min(1).max(MAX_AVATAR_BYTES),
});

export const confirmAvatarUploadSchema = z.object({ key: z.string().min(1).max(512) });

/**
 * The most a banner (profile or server) can weigh. More than an avatar: it's wider and,
 * animated, a 5:2 GIF takes up quite a bit. It's checked before uploading on the client,
 * signed in the URL and checked again on confirming.
 */
export const MAX_BANNER_BYTES = 10 * 1024 * 1024;

/**
 * Requesting a banner upload. Unlike the avatar, the size is requested here and goes signed
 * in the URL (`content-length`): the storage rejects another one, so more than requested
 * can't be uploaded even if it's never confirmed (docs/09).
 */
export const createBannerUploadSchema = z.object({
  format: avatarFormatSchema,
  size: z.number().int().min(1).max(MAX_BANNER_BYTES),
});

/**
 * Public view of a user. It's the same shape the REST API returns and the one that travels
 * over the gateway: a single definition so they can't diverge.
 */
/**
 * Bits of `users.flags` (docs/02): badges shown on the profile. They travel as a string
 * because it's a bigint.
 */
export const UserFlag = {
  STAFF: 1n << 0n,
  VERIFIED: 1n << 1n,
  EARLY_SUPPORTER: 1n << 2n,
  /** Plus or Pro with perks (docs/06): the subscriber badge. */
  SUBSCRIBER: 1n << 3n,
  /**
   * A bot whose application the staff verified (Klang 0.0.28, D.10): the mark next to its BOT
   * tag, and Discord's `VERIFIED_BOT` in the compatible user. Set when approving, in the same
   * transaction; it travels in every copy of the bot, so nothing else is read to show it.
   */
  VERIFIED_BOT: 1n << 4n,
} as const;

export function hasUserFlag(flags: string | bigint, flag: bigint): boolean {
  return (BigInt(flags) & flag) !== 0n;
}

export const publicUserSchema = z.object({
  id: snowflakeSchema,
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  accentColor: z.number().int().nullable(),
  bio: z.string().nullable(),
  isAnonymous: z.boolean(),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  status: presenceStatusSchema,
  flags: snowflakeSchema,
  /**
   * The number of their Overture Pass, if they have it live and show it (docs/06): the
   * "Overture #042" badge. Optional when reading: an older API doesn't send it.
   */
  overture: z.int().nullable().default(null),
  createdAt: z.string(),
  /**
   * `true` for the user of an application (Klang 0.0.25, docs/02, bots and applications): the
   * BOT tag goes next to its name everywhere. **Only sent when true**, and missing in a person:
   * the copies of people stay as they were, and a gateway or an API from before 0.0.25 doesn't
   * send it (a bot's tag can be missing for a few minutes while a deploy switches, docs/03).
   * Read it as `user.bot === true`. Old webs drop it (Zod strips unknown keys), and
   * `MIN_WEB_VERSION` 0.0.25 reloads them.
   */
  bot: z.boolean().optional(),
  /**
   * Klang 0.0.28 (docs/03, more profile), part of the profile: pronouns (P2), the two-colour theme
   * (P4) and the links (P5). Optional to read: an API or a gateway from before 0.0.28 doesn't
   * send them, and then there are none (`null`, `null`, `[]`).
   */
  pronouns: z.string().nullable().optional(),
  profileColors: profileColorsSchema.nullable().optional(),
  profileLinks: z.array(profileLinkSchema).optional(),
  /**
   * Your custom status (P1), **only in your own copy** (`/users/@me`, `USER_UPDATE`, the `READY`'s
   * `user`): it's presence, not profile, and follows "Who can see your status" (R6). Everyone
   * else's travels in `PRESENCE_UPDATE` and in the `customStatuses` lists, never here. Optional to
   * read: missing is none.
   */
  customStatus: customStatusSchema.nullable().optional(),
});

/**
 * What's seen of a person everywhere they show up —a message, a member list, a friend,
 * their profile—: their name, their face, their banner, their bio, their colour and their
 * badges. It's what travels in `USER_PROFILE_UPDATE` to whoever shares something with them
 * (docs/03).
 *
 * Neither the email, which is theirs, nor the status: the status is the presence, which has
 * its own event and which, for someone invisible, can't say more than "offline". Since 0.0.25,
 * whether it's a bot: it never changes, but a copy from a gateway before 0.0.25 lacks it, and a
 * fresh one has to be able to bring it.
 */
export const PROFILE_FIELDS = [
  'username',
  'displayName',
  'avatarUrl',
  'bannerUrl',
  'accentColor',
  'bio',
  'flags',
  'overture',
  'isAnonymous',
  'bot',
  // Klang 0.0.28: compared by value (`sameProfile`), they're an array and a list.
  'pronouns',
  'profileColors',
  'profileLinks',
] as const;

export const publicProfileSchema = publicUserSchema.pick({
  id: true,
  username: true,
  displayName: true,
  avatarUrl: true,
  bannerUrl: true,
  accentColor: true,
  bio: true,
  flags: true,
  overture: true,
  isAnonymous: true,
  bot: true,
  pronouns: true,
  profileColors: true,
  profileLinks: true,
});

export type PublicProfile = z.infer<typeof publicProfileSchema>;

/** A person's profile, taken from any copy of them (yours included). */
export function profileOf(user: PublicProfile): PublicProfile {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    bannerUrl: user.bannerUrl,
    accentColor: user.accentColor,
    bio: user.bio,
    flags: user.flags,
    overture: user.overture,
    isAnonymous: user.isAnonymous,
    // Only when it's a bot (0.0.25): a person's profile stays as it was.
    ...(user.bot === true ? { bot: true } : {}),
    // Klang 0.0.28: only when the copy brings them (an older API or gateway doesn't).
    ...(user.pronouns === undefined ? {} : { pronouns: user.pronouns }),
    ...(user.profileColors === undefined ? {} : { profileColors: user.profileColors }),
    ...(user.profileLinks === undefined ? {} : { profileLinks: user.profileLinks }),
  };
}

/** Two values of a profile field: the 0.0.28 ones are an array and a list, compared by value. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Whether two copies of a person look the same. */
export function sameProfile(a: PublicProfile, b: PublicProfile): boolean {
  return a.id === b.id && PROFILE_FIELDS.every((field) => sameValue(a[field], b[field]));
}

export const userSettingsSchema = z.object({
  userId: snowflakeSchema,
  theme: themeSchema,
  density: densitySchema,
  locale: languageSchema.nullable(),
  inputDeviceId: z.string().nullable(),
  outputDeviceId: z.string().nullable(),
  inputVolume: z.number().int(),
  outputVolume: z.number().int(),
  pttEnabled: z.boolean(),
  pttKeybind: z.string().nullable(),
  noiseSuppression: z.boolean(),
  developerMode: z.boolean(),
  showActivity: z.boolean(),
  /** Default on read: a gateway or an API from before the history doesn't send it. */
  showRecentGames: z.boolean().default(true),
  /** Default on read: a gateway or an API from before the stats doesn't send it. */
  showInServerStats: z.boolean().default(true),
  directMessagesFrom: whoCanDmSchema,
  /**
   * Klang 0.0.28 (R1, R2, R6, R5). Default on read: an API or a gateway from before 0.0.28 doesn't
   * send them, and these defaults are what the columns start with.
   */
  friendRequestsFrom: friendRequestsFromSchema.default('everyone'),
  messageRequests: z.boolean().default(true),
  presenceAudience: presenceAudienceSchema.default('everyone'),
  showMutuals: z.boolean().default(true),
  /** Whole and with whatever's missing defaulted: an older API doesn't send them. */
  notificationPreferences: notificationPreferencesSchema.default({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
  }),
  themePreset: klangThemeIdSchema.nullable(),
  themeId: snowflakeSchema.nullable(),
  uiAccent: z.number().int().nullable(),
  fontScale: z.number().int(),
  cornerRadius: z.number().int(),
});

export type PublicUser = z.infer<typeof publicUserSchema>;
export type UserSettingsPayload = z.infer<typeof userSettingsSchema>;
export type UserStatus = z.infer<typeof userStatusSchema>;
export type PresenceStatus = z.infer<typeof presenceStatusSchema>;

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;
export type ClaimAccountInput = z.infer<typeof claimAccountSchema>;

/** A server two people share, just enough to paint it on a profile. */
export const mutualServerSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  iconUrl: z.string().nullable(),
});

/**
 * What two people have in common, for the profile in a DM's right column
 * (`GET /users/:userId/mutuals`): servers and friends, 100 at most of each.
 */
export const mutualsSchema = z.object({
  mutualGuilds: z.array(mutualServerSchema),
  mutualFriends: z.array(publicUserSchema),
});

export type MutualServer = z.infer<typeof mutualServerSchema>;
export type Mutuals = z.infer<typeof mutualsSchema>;

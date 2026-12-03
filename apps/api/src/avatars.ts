/**
 * Uploading identity images: a user's avatar and banner, a group's or a server's icon and
 * a server's banner.
 *
 * The file goes straight from the browser to storage with a presigned URL; only two short
 * requests go through the API. The server decides everything that matters:
 *
 *  - The server makes up the key, under the image owner's prefix, so nobody can write or
 *    claim someone else's object.
 *  - The presigned URL **binds** the `content-type`, which besides has to be on our
 *    allowlist: the stored object can't end up being `text/html`. It also binds the size,
 *    which is asked before uploading (avatars and icons too, since November 2026).
 *  - On confirming, the first bytes are read and the file's real signature is checked
 *    (magic bytes, never the extension), and its dimensions (`maxSide`, docs/09). If it
 *    doesn't match, if it's too heavy or too big, it's deleted. All of it bound to the version that was
 *    checked (pending-image.ts): a file uploaded again in between isn't copied.
 *  - It's uploaded to `pending/` and on confirming it's copied to its place: what's
 *    never confirmed is deleted the next day by the bucket's lifecycle rule (docs/09).
 */
import { planOf } from '@klang/db';
import {
  ErrorCode,
  MAX_AVATAR_BYTES,
  MAX_BANNER_BYTES,
  THEME_BACKGROUND_MAX_BYTES,
  generate,
  getEntitlements,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { contentTypeOf, detectImageFormat, extensionOf, type ImageFormat } from './image.js';
import { entitlementsInGuild } from './limits.js';
import { pixelsError, promotePendingImage, readPendingImage } from './pending-image.js';
import {
  PENDING_PREFIX,
  pendingRest,
  createUploadUrl,
  deleteObject,
  deleteObjects,
  imageKeyOf,
  listKeys,
  publicUrlFor,
  putObject,
} from './storage.js';

/** More per-server images than any server will have: the cap of the listing when deleting one. */
const MEMBER_IMAGES_CAP = 100_000;

/**
 * The longest side each kind accepts, in pixels (docs/09, uploads): what a client has to
 * decode to paint it. 4096 holds a 4K screen's width and today's phone photos (4032).
 */
const MAX_AVATAR_SIDE = 4096;
const MAX_BANNER_SIDE = 4096;
/** A background fills the whole window: a 5K screen's width. */
const MAX_THEME_BACKGROUND_SIDE = 5120;

/**
 * GIF only with a plan that allows animated images (docs/06): Plus and Pro's avatar and
 * banner, and the icon and banner of a server with a tier. An animated WebP or PNG count
 * the same: the file is checked, not the extension.
 */
const ALLOWED_FORMATS = ['png', 'jpeg', 'webp', 'gif'] as const;

/** What someone is told when uploading something animated without being allowed to. */
export type AnimationPolicy =
  { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

function noAnimated(reason: string): never {
  throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, { animated: reason });
}

type AllowedFormat = (typeof ALLOWED_FORMATS)[number];

function isAllowed(format: ImageFormat | null): format is AllowedFormat {
  return format !== null && (ALLOWED_FORMATS as readonly string[]).includes(format);
}

export interface ImageUpload {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
}

/** How much it may weigh and how much it will: it's signed in the URL. */
interface SizeLimits {
  readonly maxBytes: number;
  /** The declared one, signed in the URL. */
  readonly size: number;
}

/** What's checked on confirming: the weight and the longest side. */
interface ConfirmLimits {
  readonly maxBytes: number;
  readonly maxSide: number;
}

const AVATAR_CONFIRM: ConfirmLimits = { maxBytes: MAX_AVATAR_BYTES, maxSide: MAX_AVATAR_SIDE };
const BANNER_CONFIRM: ConfirmLimits = { maxBytes: MAX_BANNER_BYTES, maxSide: MAX_BANNER_SIDE };

/**
 * The prefix is what binds each image to its owner.
 *
 * On confirming, the key is checked to start with it, and that's why the key can travel
 * through the client without risk: whoever makes up someone else's doesn't get past here.
 */
export function avatarPrefix(userId: bigint): string {
  return `avatars/${userId.toString()}/`;
}

/** A user's banners. When their account is deleted the whole folder goes (GDPR). */
export function bannerPrefix(userId: bigint): string {
  return `banners/${userId.toString()}/`;
}

export function groupIconPrefix(guildId: bigint): string {
  return `iconos/${guildId.toString()}/`;
}

/** An incoming webhook's avatars (docs/02, incoming webhooks), under the webhook's id. */
export function webhookAvatarPrefix(webhookId: bigint): string {
  return `webhooks/${webhookId.toString()}/`;
}

export function guildBannerPrefix(guildId: bigint): string {
  return `banners-de-servidor/${guildId.toString()}/`; // spanish-ok: R2 prefix of the objects already stored
}

async function createImageUpload(
  prefix: string,
  requestedFormat: string,
  animated: AnimationPolicy,
  limits: SizeLimits,
): Promise<ImageUpload> {
  if (requestedFormat === 'gif' && !animated.allowed) noAnimated(animated.reason);
  if (!isAllowed(requestedFormat as ImageFormat)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      format: `Supported formats: ${ALLOWED_FORMATS.join(', ')}.`,
    });
  }
  if (limits.size > limits.maxBytes) tooLarge(limits.maxBytes);

  const format = requestedFormat as AllowedFormat;
  // It's uploaded to `pending/`: if it's never confirmed, the lifecycle rule deletes it.
  const key = `${PENDING_PREFIX}${prefix}${generate().toString()}.${extensionOf(format)}`;

  return {
    key,
    uploadUrl: await createUploadUrl(key, contentTypeOf(format), { contentLength: limits.size }),
    maxBytes: limits.maxBytes,
  };
}

function tooLarge(maxBytes: number): never {
  throw new ApiError(ErrorCode.INVALID_BODY, 413, {
    size: `The image can’t be larger than ${String(maxBytes / 1024 / 1024)} MB.`,
  });
}

/**
 * Returns the public URL already validated, ready to store.
 *
 * It checks it in `pending/` and, if it's valid, copies it to its place (`avatars/…`)
 * and deletes it from there: confirming is exactly that, getting out of what the
 * lifecycle rule deletes.
 */
async function confirmImageUpload(
  prefix: string,
  key: string,
  animated: AnimationPolicy,
  limits: ConfirmLimits,
): Promise<string> {
  return publicUrlFor(await confirmImageKey(prefix, key, animated, limits));
}

/** The same, returning the object's key instead of its URL (a webhook stores the key). */
async function confirmImageKey(
  prefix: string,
  key: string,
  animated: AnimationPolicy,
  { maxBytes, maxSide }: ConfirmLimits,
): Promise<string> {
  const rest = pendingRest(key, prefix);
  if (rest === null) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
  // And exactly with the shape the server gave it: with `startsWith` alone, a key like
  // `avatars/1/../2/x.png` got through, and the browser resolves the `..` of the public
  // URL. The same extensions `extensionOf` gives: without `gif`, a Plus animated GIF was
  // uploaded and then rejected here with a 403.
  if (!/^\d+\.(?:png|jpg|webp|gif)$/.test(rest)) {
    throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
  }

  const image = await readPendingImage(key);
  if (!image) throw new ApiError(ErrorCode.UNKNOWN_ERROR, 404);

  if (image.size > maxBytes) {
    await deleteObject(key);
    tooLarge(maxBytes);
  }

  if (!isAllowed(image.format)) {
    await deleteObject(key);
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      format: 'That file isn’t a supported image.',
    });
  }

  if (!animated.allowed && image.animated) {
    await deleteObject(key);
    noAnimated(animated.reason);
  }

  const tooBig = pixelsError(image, maxSide);
  if (tooBig) {
    await deleteObject(key);
    throw tooBig;
  }

  // Exactly the version just checked (pending-image.ts).
  const finalKey = withAnimatedMark(prefix + rest, image.animated);
  await promotePendingImage(key, finalKey, image);
  // If deleting fails nothing happens: the lifecycle rule removes it tomorrow.
  await deleteObject(key).catch(() => undefined);
  return finalKey;
}

/**
 * Animated images are stored with `a_` before the name (`iconos/1/a_2.webp`), like in
 * Discord: the client keeps it still in lists and animates it on hover (docs/08), and it
 * wouldn't know from the extension, because a WebP or a PNG can also move.
 */
export function withAnimatedMark(key: string, animated: boolean): string {
  if (!animated) return key;
  const slash = key.lastIndexOf('/');
  return `${key.slice(0, slash + 1)}a_${key.slice(slash + 1)}`;
}

export function createAvatarUpload(
  userId: bigint,
  format: string,
  size: number,
  animated: AnimationPolicy,
): Promise<ImageUpload> {
  return createImageUpload(avatarPrefix(userId), format, animated, {
    maxBytes: MAX_AVATAR_BYTES,
    size,
  });
}

export function confirmAvatarUpload(
  userId: bigint,
  key: string,
  animated: AnimationPolicy,
): Promise<string> {
  return confirmImageUpload(avatarPrefix(userId), key, animated, AVATAR_CONFIRM);
}

export function createGroupIconUpload(
  guildId: bigint,
  format: string,
  size: number,
  animated: AnimationPolicy,
): Promise<ImageUpload> {
  return createImageUpload(groupIconPrefix(guildId), format, animated, {
    maxBytes: MAX_AVATAR_BYTES,
    size,
  });
}

export function confirmGroupIconUpload(
  guildId: bigint,
  key: string,
  animated: AnimationPolicy,
): Promise<string> {
  return confirmImageUpload(groupIconPrefix(guildId), key, animated, AVATAR_CONFIRM);
}

/**
 * An incoming webhook's avatar (docs/02, incoming webhooks): the same path as a group's icon
 * (signed size, magic bytes, dimensions), never animated.
 */
const WEBHOOK_NO_ANIMATION: AnimationPolicy = {
  allowed: false,
  reason: 'A webhook’s avatar can’t be animated.',
};

export function createWebhookAvatarUpload(
  webhookId: bigint,
  format: string,
  size: number,
): Promise<ImageUpload> {
  return createImageUpload(webhookAvatarPrefix(webhookId), format, WEBHOOK_NO_ANIMATION, {
    maxBytes: MAX_AVATAR_BYTES,
    size,
  });
}

/** Checks the uploaded avatar and returns its key (`webhooks/<id>/<snowflake>.<ext>`). */
export function confirmWebhookAvatarUpload(webhookId: bigint, key: string): Promise<string> {
  return confirmImageKey(webhookAvatarPrefix(webhookId), key, WEBHOOK_NO_ANIMATION, AVATAR_CONFIRM);
}

/**
 * A webhook's avatar that comes as bytes (a bot's data URI, Klang 0.0.28): written to the same
 * `pending/` key the app's upload would use, and from there checked and promoted exactly like it
 * (`confirmWebhookAvatarUpload`: magic bytes, weight, pixels, never animated). The type is the
 * bytes', never what the URI says. Returns the stored key.
 */
export async function storeWebhookAvatar(webhookId: bigint, image: Uint8Array): Promise<string> {
  if (image.length > MAX_AVATAR_BYTES) tooLarge(MAX_AVATAR_BYTES);
  const format = detectImageFormat(image);
  if (!isAllowed(format)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      avatar: 'That file isn’t a PNG, JPEG, WebP or GIF image.',
    });
  }
  const key = `${PENDING_PREFIX}${webhookAvatarPrefix(webhookId)}${generate().toString()}.${extensionOf(format)}`;
  await putObject(key, image, contentTypeOf(format));
  try {
    return await confirmWebhookAvatarUpload(webhookId, key);
  } catch (error) {
    // What it rejects it already removed; a failure before reading leaves the object.
    await deleteObject(key).catch(() => undefined);
    throw error;
  }
}

/**
 * An application's icon, which is also its bot's avatar (Klang 0.0.25, docs/02 "Bots y
 * aplicaciones"): `app-icons/<id>/<snowflake>.<ext>`, the same path as a webhook's avatar (signed
 * size, magic bytes, dimensions), never animated.
 */
export function applicationIconPrefix(applicationId: bigint): string {
  return `app-icons/${applicationId.toString()}/`;
}

const APPLICATION_NO_ANIMATION: AnimationPolicy = {
  allowed: false,
  reason: 'An application’s icon can’t be animated.',
};

export function createApplicationIconUpload(
  applicationId: bigint,
  format: string,
  size: number,
): Promise<ImageUpload> {
  return createImageUpload(applicationIconPrefix(applicationId), format, APPLICATION_NO_ANIMATION, {
    maxBytes: MAX_AVATAR_BYTES,
    size,
  });
}

/** Checks the uploaded icon and returns its key (`app-icons/<id>/<snowflake>.<ext>`). */
export function confirmApplicationIconUpload(applicationId: bigint, key: string): Promise<string> {
  return confirmImageKey(
    applicationIconPrefix(applicationId),
    key,
    APPLICATION_NO_ANIMATION,
    AVATAR_CONFIRM,
  );
}

export function createProfileBannerUpload(
  userId: bigint,
  format: string,
  size: number,
  animated: AnimationPolicy,
): Promise<ImageUpload> {
  return createImageUpload(bannerPrefix(userId), format, animated, {
    maxBytes: MAX_BANNER_BYTES,
    size,
  });
}

export function confirmProfileBannerUpload(
  userId: bigint,
  key: string,
  animated: AnimationPolicy,
): Promise<string> {
  return confirmImageUpload(bannerPrefix(userId), key, animated, BANNER_CONFIRM);
}

export function createGuildBannerUpload(
  guildId: bigint,
  format: string,
  size: number,
): Promise<ImageUpload> {
  // Whoever gets here already has the banner (Tier 1 or more), and with it animated ones.
  return createImageUpload(
    guildBannerPrefix(guildId),
    format,
    { allowed: true },
    {
      maxBytes: MAX_BANNER_BYTES,
      size,
    },
  );
}

export function confirmGuildBannerUpload(guildId: bigint, key: string): Promise<string> {
  return confirmImageUpload(guildBannerPrefix(guildId), key, { allowed: true }, BANNER_CONFIRM);
}

// --- The per-server profile (Klang 0.0.28, P3; docs/02, `guild_members`) ---

/**
 * Someone's avatar in one server: `guild-avatars/<guild>/<user>/`. The server first, so that
 * deleting a whole server takes all of them with one listing (`memberImagesPrefixes`).
 */
export function memberAvatarPrefix(guildId: bigint, userId: bigint): string {
  return `guild-avatars/${guildId.toString()}/${userId.toString()}/`;
}

/** Someone's banner in one server: `guild-banners/<guild>/<user>/`. */
export function memberBannerPrefix(guildId: bigint, userId: bigint): string {
  return `guild-banners/${guildId.toString()}/${userId.toString()}/`;
}

/** Every member's images of a server: what goes when the server is deleted. */
export function memberImagesPrefixes(guildId: bigint): readonly string[] {
  return [`guild-avatars/${guildId.toString()}/`, `guild-banners/${guildId.toString()}/`];
}

/** The same sizes and checks as the global avatar; animated, with the same plan rule. */
export function createMemberAvatarUpload(
  guildId: bigint,
  userId: bigint,
  format: string,
  size: number,
  animated: AnimationPolicy,
): Promise<ImageUpload> {
  return createImageUpload(memberAvatarPrefix(guildId, userId), format, animated, {
    maxBytes: MAX_AVATAR_BYTES,
    size,
  });
}

export function confirmMemberAvatarUpload(
  guildId: bigint,
  userId: bigint,
  key: string,
  animated: AnimationPolicy,
): Promise<string> {
  return confirmImageUpload(memberAvatarPrefix(guildId, userId), key, animated, AVATAR_CONFIRM);
}

/** The same sizes and checks as the global banner. */
export function createMemberBannerUpload(
  guildId: bigint,
  userId: bigint,
  format: string,
  size: number,
  animated: AnimationPolicy,
): Promise<ImageUpload> {
  return createImageUpload(memberBannerPrefix(guildId, userId), format, animated, {
    maxBytes: MAX_BANNER_BYTES,
    size,
  });
}

export function confirmMemberBannerUpload(
  guildId: bigint,
  userId: bigint,
  key: string,
  animated: AnimationPolicy,
): Promise<string> {
  return confirmImageUpload(memberBannerPrefix(guildId, userId), key, animated, BANNER_CONFIRM);
}

/**
 * Deletes someone's per-server images that stop being used: replaced, removed, or because they
 * left the server (docs/02, "Perfil y privacidad"). Only ours and under their prefix in that
 * server (`imageKeyOf`): something whose owner isn't known is never deleted. Best effort: if
 * storage fails nothing breaks, the row no longer points at it.
 */
export async function deleteMemberImages(
  guildId: bigint,
  userId: bigint,
  images: { readonly avatarUrl?: string | null; readonly bannerUrl?: string | null },
): Promise<void> {
  const keys = [
    images.avatarUrl ? imageKeyOf(images.avatarUrl, memberAvatarPrefix(guildId, userId)) : null,
    images.bannerUrl ? imageKeyOf(images.bannerUrl, memberBannerPrefix(guildId, userId)) : null,
  ].filter((key): key is string => key !== null);
  await Promise.all(keys.map((key) => deleteObject(key).catch(() => undefined)));
}

/** All the members' images of a server that's being deleted. Best effort, like the rest of its files. */
export async function deleteAllMemberImages(guildId: bigint): Promise<void> {
  for (const prefix of memberImagesPrefixes(guildId)) {
    await listKeys(prefix, MEMBER_IMAGES_CAP)
      .then(deleteObjects)
      .catch(() => undefined);
  }
}

/**
 * The background images of a user's themes (docs/02, themes). When their account is
 * deleted the whole folder goes, like their banners'.
 */
export function themeBackgroundPrefix(userId: bigint): string {
  return `temas/${userId.toString()}/`; // spanish-ok: R2 prefix of the objects already stored
}

/**
 * Never animated: a background moving behind the whole app costs battery and distracts,
 * and for the same reasons there's no GIF (the schema checks it and here the file is
 * checked).
 */
const STILL_BACKGROUND: AnimationPolicy = {
  allowed: false,
  reason: 'A theme background can’t be animated.',
};

export function createThemeBackgroundUpload(
  userId: bigint,
  format: string,
  size: number,
): Promise<ImageUpload> {
  return createImageUpload(themeBackgroundPrefix(userId), format, STILL_BACKGROUND, {
    maxBytes: THEME_BACKGROUND_MAX_BYTES,
    size,
  });
}

export function confirmThemeBackgroundUpload(userId: bigint, key: string): Promise<string> {
  return confirmImageUpload(themeBackgroundPrefix(userId), key, STILL_BACKGROUND, {
    maxBytes: THEME_BACKGROUND_MAX_BYTES,
    maxSide: MAX_THEME_BACKGROUND_SIDE,
  });
}

/** The animated avatar is for Plus and Pro. */
export async function profileAnimationPolicy(userId: bigint): Promise<AnimationPolicy> {
  return getEntitlements(null, await planOf(db, userId)).animatedProfile
    ? { allowed: true }
    : { allowed: false, reason: 'Animated avatars are for Plus and Pro.' };
}

/** The animated banner, like the avatar: for Plus and Pro. The static one, for anyone registered. */
export async function bannerAnimationPolicy(userId: bigint): Promise<AnimationPolicy> {
  return getEntitlements(null, await planOf(db, userId)).animatedProfile
    ? { allowed: true }
    : { allowed: false, reason: 'Animated banners are for Plus and Pro.' };
}

/**
 * The two-colour profile theme (Klang 0.0.28, P4; docs/15): setting or changing it, for Plus and
 * Pro, with the plan in Postgres (`planOf`), never what the client says. Removing it, or sending
 * the same pair again, doesn't come here; and if the plan ends, it stays (docs/07, Q2).
 */
export async function assertProfileColorsAllowed(userId: bigint): Promise<void> {
  if (getEntitlements(null, await planOf(db, userId)).profileColors) return;
  throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
    profileColors: 'The two-colour profile theme is for Plus and Pro.',
  });
}

/** The animated icon, for servers with Tier 1 or more. */
export async function guildAnimationPolicy(guildId: bigint): Promise<AnimationPolicy> {
  return (await entitlementsInGuild(guildId, null)).animatedGuildIcon
    ? { allowed: true }
    : { allowed: false, reason: 'Animated icons are for servers with Tier 1 or higher.' };
}

/**
 * A server's banner, of any kind, is for Tier 1 and up. It's checked when requesting the
 * upload and again when confirming it: the tier can expire in between.
 */
export async function assertGuildBannerAllowed(guildId: bigint): Promise<void> {
  if (!(await entitlementsInGuild(guildId, null)).guildBanner) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      banner: 'Banners are for servers with Tier 1 or higher.',
    });
  }
}

/** Groups have no plan: their icon doesn't move. */
export const GROUP_NO_ANIMATION: AnimationPolicy = {
  allowed: false,
  reason: 'A group icon can’t be animated.',
};

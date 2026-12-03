/**
 * Your profile in one server (Klang 0.0.28, P3; docs/02, the 0.0.28 profile and privacy section,
 * and docs/03, the 0.0.28 profile section): your own avatar, banner and bio there. Where
 * something of that server shows, those; elsewhere, the global ones.
 *
 * - **Only yours and only in servers**: every route is `@me`, and a DM or a group is a guild
 *   too (docs/02), so it's checked to be a server; for whoever isn't inside, it doesn't exist
 *   (404, like the rest).
 * - **The images**, the same path, sizes and checks as the global ones (avatars.ts: signed
 *   size, magic bytes, dimensions); animated, with Plus or Pro (`profileAnimationPolicy`,
 *   docs/15), checked when asking and again on confirming. The banner, for registered accounts,
 *   like the global one. A replaced or removed image is deleted from storage; leaving the server
 *   deletes them too (`kickMember`, `banMember`).
 * - **Everyone in the server learns** with a `GUILD_MEMBER_UPDATE`, like a nickname: it doesn't
 *   change who sees what, so the access cache stays (docs/01, critical path).
 */
import { and, eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, type GuildMember } from '@klang/shared';

import {
  bannerAnimationPolicy,
  confirmMemberAvatarUpload,
  confirmMemberBannerUpload,
  createMemberAvatarUpload,
  createMemberBannerUpload,
  deleteMemberImages,
  profileAnimationPolicy,
  type ImageUpload,
} from './avatars.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { memberOf } from './servers.js';
import { isGuildSuspended } from './validity.js';

/** Which image: the avatar or the banner. */
export type GuildProfileImage = 'avatar' | 'banner';

interface OwnProfile {
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly bio: string | null;
}

/**
 * Your profile in that server as stored, by `guild_members`' primary key with its guild. Not a
 * server, not inside or suspended: 404, as if it didn't exist.
 */
async function ownProfileIn(guildId: bigint, userId: bigint): Promise<OwnProfile> {
  const [row] = await db
    .select({
      type: schema.guilds.type,
      avatarUrl: schema.guildMembers.avatarUrl,
      bannerUrl: schema.guildMembers.bannerUrl,
      bio: schema.guildMembers.bio,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (row?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  if (await isGuildSuspended(guildId)) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return row;
}

/** The banner, like the global one: an anonymous account lives in a browser and its file would be orphaned. */
function assertMayHaveBanner(image: GuildProfileImage, isAnonymous: boolean): void {
  if (image === 'banner' && isAnonymous) {
    throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403, {
      account: 'Sign up to set a banner.',
    });
  }
}

function animationPolicy(image: GuildProfileImage, userId: bigint) {
  return image === 'avatar' ? profileAnimationPolicy(userId) : bannerAnimationPolicy(userId);
}

/** Asks for the presigned URL to upload your avatar or banner in that server. */
export async function requestGuildImageUpload(input: {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly isAnonymous: boolean;
  readonly image: GuildProfileImage;
  readonly format: string;
  readonly size: number;
}): Promise<ImageUpload> {
  assertMayHaveBanner(input.image, input.isAnonymous);
  await ownProfileIn(input.guildId, input.userId);
  const animated = await animationPolicy(input.image, input.userId);
  return input.image === 'avatar'
    ? createMemberAvatarUpload(input.guildId, input.userId, input.format, input.size, animated)
    : createMemberBannerUpload(input.guildId, input.userId, input.format, input.size, animated);
}

/** Checks what was uploaded and, only then, sets it; the previous one is deleted. */
export async function confirmGuildImage(input: {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly isAnonymous: boolean;
  readonly image: GuildProfileImage;
  readonly key: string;
}): Promise<GuildMember> {
  const { guildId, userId, image } = input;
  assertMayHaveBanner(image, input.isAnonymous);
  const before = await ownProfileIn(guildId, userId);
  // The plan again: it may have expired since the URL was asked for (docs/15).
  const animated = await animationPolicy(image, userId);
  const url =
    image === 'avatar'
      ? await confirmMemberAvatarUpload(guildId, userId, input.key, animated)
      : await confirmMemberBannerUpload(guildId, userId, input.key, animated);
  return save(
    guildId,
    userId,
    before,
    image === 'avatar' ? { avatarUrl: url } : { bannerUrl: url },
  );
}

/** Back to the global one: the server's image is deleted. Without one, nothing is written or announced. */
export async function removeGuildImage(
  guildId: bigint,
  userId: bigint,
  image: GuildProfileImage,
): Promise<GuildMember> {
  const before = await ownProfileIn(guildId, userId);
  return save(
    guildId,
    userId,
    before,
    image === 'avatar' ? { avatarUrl: null } : { bannerUrl: null },
  );
}

/** Your bio in that server (already validated: ≤ 190, trimmed); `null` goes back to the global one. */
export async function setGuildBio(
  guildId: bigint,
  userId: bigint,
  bio: string | null,
): Promise<GuildMember> {
  const before = await ownProfileIn(guildId, userId);
  return save(guildId, userId, before, { bio });
}

/**
 * Writes what changed, deletes the image that stops being used and tells the whole server. The
 * same thing again neither writes nor announces (like a nickname).
 */
async function save(
  guildId: bigint,
  userId: bigint,
  before: OwnProfile,
  change: Partial<OwnProfile>,
): Promise<GuildMember> {
  const changed = (Object.keys(change) as (keyof OwnProfile)[]).some(
    (field) => change[field] !== before[field],
  );
  if (changed) {
    await db
      .update(schema.guildMembers)
      .set(change)
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)));
    await deleteMemberImages(guildId, userId, {
      avatarUrl: change.avatarUrl !== undefined ? before.avatarUrl : null,
      bannerUrl: change.bannerUrl !== undefined ? before.bannerUrl : null,
    });
  }
  const member = await memberOf(guildId, userId);
  // Left in between: as if it didn't exist.
  if (!member) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  if (changed) {
    await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, member, {
      changesAccess: false,
    });
  }
  return member;
}

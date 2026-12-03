/**
 * A server's emojis and stickers, with an explicit actor (docs/12, 12.2; docs/02, server emojis
 * and stickers). Taken out of the `/api/v1` handlers (routes/emojis.ts, routes/stickers.ts) without
 * changing what they do (0.0.27, U12), so a bot (`/api/v10`) goes through the same permission
 * (`MANAGE_GUILD_EXPRESSIONS`, docs/04), the same per-server bucket, the same caps per tier
 * (docs/06), the same file checks (magic bytes, size, pixels), the same audit rows and the same
 * `GUILD_EMOJIS_UPDATE` / `GUILD_STICKERS_UPDATE`.
 *
 * What's only a bot's: the **reason** (`X-Audit-Log-Reason`) in the audit rows, and an emoji's
 * image that comes inside the JSON (a data URI, as Discord takes it) instead of going up to a
 * presigned URL: the API writes it to the same `pending/` key the app would have uploaded to,
 * and from there it's checked and promoted exactly like the app's (`createEmojiFromImageAs`).
 */
import { ErrorCode, EMOJI_MAX_BYTES, Permission, type StickerWithAuthor } from '@klang/shared';

import {
  announceEmojis,
  assertServerGuild,
  createEmoji,
  deleteEmoji,
  emojisWithAuthor,
  renameEmoji,
  reserveEmojiKey,
} from '../emojis.js';
import { ApiError } from '../errors.js';
import { contentTypeOf, detectImageFormat } from '../image.js';
import { requireGuildPermission, type GuildAccess } from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { audit } from '../servers.js';
import {
  announceStickers,
  assertStickerRoom,
  createSticker,
  deleteSticker,
  editSticker,
  isStickerFormat,
  pendingStickerKey,
  stickersWithAuthor,
  type StickerChange,
} from '../stickers.js';
import { deleteObject, putObject } from '../storage.js';

import type { Actor, ServiceContext } from './actor.js';
import { withReason, type AuditReason } from './audit-reason.js';

/** Managing a server's emojis and stickers: the permission and that it's a server. */
async function requireManage(actor: Actor, guildId: bigint): Promise<GuildAccess> {
  const access = await requireGuildPermission(
    guildId,
    actor.userId,
    Permission.MANAGE_GUILD_EXPRESSIONS,
  );
  await assertServerGuild(guildId);
  return access;
}

// --- Emojis ---

/** The emojis with who uploaded them (Settings › Emojis): with the permission. */
export async function listEmojisAs(actor: Actor, guildId: bigint) {
  await requireManage(actor, guildId);
  return emojisWithAuthor(guildId);
}

/** Creates an emoji with what was uploaded to `key` (the app's presigned URL), and tells everyone. */
export async function createEmojiAs(
  actor: Actor,
  guildId: bigint,
  input: { readonly name: string; readonly key: string },
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.emojis, guildId.toString());
  return created(actor, guildId, input, options);
}

async function created(
  actor: Actor,
  guildId: bigint,
  input: { readonly name: string; readonly key: string },
  options: AuditReason,
) {
  const emoji = await createEmoji({ guildId, userId: actor.userId, ...input });
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'emoji_create',
    targetId: BigInt(emoji.id),
    ...withReason({ name: { before: null, after: emoji.name } }, options.reason),
  });
  await announceEmojis(guildId);
  return emoji;
}

/**
 * Creates an emoji from the image's bytes (a bot's data URI, 0.0.27). In this order: the
 * permission, the bucket, the size (256 KB), the type by its magic bytes and whether one more fits
 * (`reserveEmojiKey`), all before anything is written; then the bytes go to their `pending/` key
 * and `createEmoji` checks and promotes them as it does the app's upload. Whatever is rejected
 * there is removed from `pending/` by it.
 */
export async function createEmojiFromImageAs(
  actor: Actor,
  guildId: bigint,
  input: { readonly name: string; readonly image: Uint8Array },
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.emojis, guildId.toString());
  if (input.image.length > EMOJI_MAX_BYTES) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, [
      {
        path: 'image',
        message: `An emoji can’t be larger than ${String(EMOJI_MAX_BYTES / 1024)} KB.`,
      },
    ]);
  }
  const format = detectImageFormat(input.image);
  if (format === null) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, [
      { path: 'image', message: 'That file isn’t a PNG, JPEG, WebP or GIF image.' },
    ]);
  }
  const key = await reserveEmojiKey(guildId, format);
  await putObject(key, input.image, contentTypeOf(format));
  try {
    return await created(actor, guildId, { name: input.name, key }, options);
  } catch (error) {
    // `createEmoji` removes what it rejects; a failure before it reads the file leaves it.
    await deleteObject(key).catch(() => undefined);
    throw error;
  }
}

/** Renames an emoji; the audit row and the event only if the name changed. */
export async function renameEmojiAs(
  actor: Actor,
  guildId: bigint,
  emojiId: bigint,
  name: string,
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.emojis, guildId.toString());
  const { previous, emoji } = await renameEmoji(guildId, emojiId, name);
  if (previous !== emoji.name) {
    await audit({
      guildId,
      actorId: actor.userId,
      action: 'emoji_update',
      targetId: emojiId,
      ...withReason({ name: { before: previous, after: emoji.name } }, options.reason),
    });
    await announceEmojis(guildId);
  }
  return emoji;
}

export async function deleteEmojiAs(
  actor: Actor,
  guildId: bigint,
  emojiId: bigint,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<void> {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.emojis, guildId.toString());
  const name = await deleteEmoji(guildId, emojiId);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'emoji_delete',
    targetId: emojiId,
    ...withReason({ name: { before: name, after: null } }, options.reason),
  });
  await announceEmojis(guildId);
}

// --- Stickers ---

/** The stickers with their description and who uploaded them: with the permission. */
export async function listStickersAs(actor: Actor, guildId: bigint) {
  await requireManage(actor, guildId);
  return stickersWithAuthor(guildId);
}

/** Creates a sticker with what was uploaded to `key` (the app's presigned URL). */
export async function createStickerAs(
  actor: Actor,
  guildId: bigint,
  input: {
    readonly name: string;
    readonly emoji: string;
    readonly description: string | null;
    readonly key: string;
  },
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.stickers, guildId.toString());
  const sticker = await createSticker({ guildId, userId: actor.userId, ...input });
  return stickerCreated(actor, guildId, sticker, options);
}

/** A new sticker's audit row and the whole list to the server. */
async function stickerCreated(
  actor: Actor,
  guildId: bigint,
  sticker: StickerWithAuthor,
  options: AuditReason,
): Promise<StickerWithAuthor> {
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'sticker_create',
    targetId: BigInt(sticker.id),
    ...withReason({ name: { before: null, after: sticker.name } }, options.reason),
  });
  await announceStickers(guildId);
  return sticker;
}

/**
 * Creates a sticker from the image's bytes (a bot's form, 0.0.28, U6). In this order: the
 * permission, the bucket and whether one more fits, all **before** the form is read (`read`), so
 * a bot without them doesn't send its file for nothing; then the type by its magic bytes (PNG,
 * WebP or GIF, as the app's), and the bytes go to their `pending/` key, from where `createSticker`
 * checks them (weight, 320 × 320, whether it moves) and promotes them as it does the app's upload.
 */
export async function createStickerFromImageAs(
  actor: Actor,
  guildId: bigint,
  read: () => Promise<{
    readonly name: string;
    readonly emoji: string;
    readonly description: string | null;
    readonly image: Uint8Array;
  }>,
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.stickers, guildId.toString());
  await assertStickerRoom(guildId);
  const { image, ...input } = await read();
  const format = detectImageFormat(image);
  if (!isStickerFormat(format)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, [
      { path: 'file', message: 'That file isn’t a PNG, WebP or GIF image.' },
    ]);
  }
  const key = pendingStickerKey(guildId, format);
  await putObject(key, image, contentTypeOf(format));
  let sticker: StickerWithAuthor;
  try {
    sticker = await createSticker({ guildId, userId: actor.userId, ...input, key });
  } catch (error) {
    // `createSticker` removes what it rejects; a failure before it reads the file leaves it.
    await deleteObject(key).catch(() => undefined);
    throw error;
  }
  return stickerCreated(actor, guildId, sticker, options);
}

/** Changes a sticker's name, emoji or description; in the audit log, only what changed. */
export async function editStickerAs(
  actor: Actor,
  guildId: bigint,
  stickerId: bigint,
  change: StickerChange,
  ctx: ServiceContext,
  options: AuditReason = {},
) {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.stickers, guildId.toString());
  const { previous: before, sticker } = await editSticker(guildId, stickerId, change);
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  if (before.name !== sticker.name) {
    changes['name'] = { before: before.name, after: sticker.name };
  }
  if (before.emoji !== sticker.emoji) {
    changes['emoji'] = { before: before.emoji, after: sticker.emoji };
  }
  if (before.description !== sticker.description) {
    changes['description'] = { before: before.description, after: sticker.description };
  }
  if (Object.keys(changes).length > 0) {
    await audit({
      guildId,
      actorId: actor.userId,
      action: 'sticker_update',
      targetId: stickerId,
      ...withReason(changes, options.reason),
    });
    await announceStickers(guildId);
  }
  return sticker;
}

export async function deleteStickerAs(
  actor: Actor,
  guildId: bigint,
  stickerId: bigint,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<void> {
  await requireManage(actor, guildId);
  await ctx.rateLimit(BUCKETS.stickers, guildId.toString());
  const deleted = await deleteSticker(guildId, stickerId);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'sticker_delete',
    targetId: stickerId,
    ...withReason({ name: { before: deleted.name, after: null } }, options.reason),
  });
  await announceStickers(guildId);
}

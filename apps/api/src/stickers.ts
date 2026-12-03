/**
 * Servers' custom stickers (docs/02, server stickers; October 24, 2026), modeled on
 * the emojis (emojis.ts).
 *
 * Uploading them goes the same way: a presigned URL with the type and the size, the file
 * straight to storage under `pending/`, and when creating the sticker what was really
 * uploaded is checked (magic bytes, never the extension), its dimensions
 * (320 × 320 at most) and whether it moves, and it's copied to its place: `stickers/<id>`,
 * without server or extension.
 *
 * Sending them is free and anywhere: whoever is in a server sends its stickers in other
 * servers, in DMs and in groups. On send that's what's checked, that the sticker is from a
 * server the writer is in; otherwise, the message doesn't go out (`6091`).
 */
import { and, count, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  STICKER_MAX_SIDE,
  STICKER_MAX_BYTES,
  MAX_STICKERS_PER_SERVER,
  fitsAsSticker,
  stickerKey,
  generate,
  getEntitlements,
  type StickerFormat,
  type StickerWithAuthor,
  type ServerSticker,
  type MessageSticker,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { contentTypeOf, extensionOf, type ImageFormat } from './image.js';
import { promotePendingImage, readPendingImage } from './pending-image.js';
import { toPublicUser } from './serializers.js';
import {
  PENDING_PREFIX,
  pendingRest,
  createUploadUrl,
  deleteObject,
  deleteObjects,
} from './storage.js';

type StickerRow = typeof schema.guildStickers.$inferSelect;

/** What's uploaded and not yet created: `pending/stickers/<guildId>/<id>.<ext>`. */
export function pendingStickerPrefix(guildId: bigint): string {
  return `${PENDING_PREFIX}stickers/${guildId.toString()}/`;
}

/** No JPEG: a sticker goes over the chat's background and needs transparency. */
const FORMATS: readonly ImageFormat[] = ['png', 'webp', 'gif'];

/** How many it has and how many its tier lets it have right now. */
async function quotaOf(
  guildId: bigint,
  client: Pick<typeof db, 'select'> = db,
): Promise<{ readonly has: number; readonly max: number }> {
  const [[guild], [tally]] = await Promise.all([
    client
      .select({ tier: schema.guilds.tier, tierExpiresAt: schema.guilds.tierExpiresAt })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
    // By the unique index (guild_id, name).
    client
      .select({ n: count() })
      .from(schema.guildStickers)
      .where(eq(schema.guildStickers.guildId, guildId)),
  ]);
  return { has: tally?.n ?? 0, max: getEntitlements(guild ?? null).maxStickers };
}

/**
 * Full: the ones its tier allows are already there. When the tier drops none are deleted
 * (docs/06), so it can have more than the cap: then no other is uploaded until it's below.
 */
function full(max: number): never {
  throw new ApiError(ErrorCode.STICKER_LIMIT_REACHED, 403, { max });
}

/** Whether one more fits (`30039` for a bot otherwise): before anything is uploaded. */
export async function assertStickerRoom(guildId: bigint): Promise<void> {
  const { has, max } = await quotaOf(guildId);
  if (has >= max) full(max);
}

/** Where a new sticker's image waits to be checked: the key `createSticker` takes. */
export function pendingStickerKey(guildId: bigint, format: StickerFormat): string {
  return `${pendingStickerPrefix(guildId)}${generate().toString()}.${extensionOf(format)}`;
}

/** Whether a detected image format is one a sticker can be (no JPEG: it has no transparency). */
export function isStickerFormat(format: ImageFormat | null): format is StickerFormat {
  return format !== null && FORMATS.includes(format);
}

export interface StickerUpload {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
}

/**
 * The URL to upload a new sticker's image. With the format and the size signed: storage
 * rejects another type or another size. If none fits anymore, it isn't even requested.
 */
export async function createStickerUpload(
  guildId: bigint,
  format: StickerFormat,
  size: number,
): Promise<StickerUpload> {
  await assertStickerRoom(guildId);
  const key = pendingStickerKey(guildId, format);
  return {
    key,
    uploadUrl: await createUploadUrl(key, contentTypeOf(format), { contentLength: size }),
    maxBytes: STICKER_MAX_BYTES,
  };
}

/** What's returned of a sticker in settings: with its description and who uploaded it. */
async function withAuthor(rows: readonly StickerRow[]): Promise<StickerWithAuthor[]> {
  const ids = [...new Set(rows.flatMap((f) => (f.userId === null ? [] : [f.userId])))];
  const authors =
    ids.length === 0
      ? []
      : await db.select().from(schema.users).where(inArray(schema.users.id, ids)).limit(ids.length);
  const byId = new Map(authors.map((u) => [u.id, u]));
  return rows.map((row) => {
    const author = row.userId === null ? undefined : byId.get(row.userId);
    return {
      id: row.id.toString(),
      guildId: row.guildId.toString(),
      name: row.name,
      emoji: row.emoji,
      description: row.description,
      animated: row.animated,
      user: author ? toPublicUser(author) : null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/** Deletes what was uploaded and says why it isn't valid. */
async function reject(key: string, error: ApiError): Promise<never> {
  await deleteObject(key).catch(() => undefined);
  throw error;
}

/**
 * Creates the sticker with what was uploaded. The key has to be exactly the one the server
 * gave for this server (otherwise, 403: nobody claims what someone else uploaded), the file
 * has to weigh what's allowed, really be one of the accepted images and fit in 320 × 320.
 * Whether it moves, the file itself says.
 *
 * The cap and the name are checked with the server's row locked: two uploads at once
 * can't go over the cap nor repeat a name.
 */
export async function createSticker(input: {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly name: string;
  readonly emoji: string;
  readonly description: string | null;
  readonly key: string;
}): Promise<StickerWithAuthor> {
  const { guildId, userId, name, emoji, description, key } = input;
  // Under `pending/` (storage.ts).
  const rest = pendingRest(key, `stickers/${guildId.toString()}/`);
  const shape = rest === null ? null : /^(\d{1,20})\.(?:png|webp|gif)$/.exec(rest);
  const idText = shape?.[1];
  if (idText === undefined) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
  const id = BigInt(idText);

  // Read once and bound to that version (pending-image.ts; docs/09, uploads).
  const image = await readPendingImage(key);
  if (!image) throw new ApiError(ErrorCode.UNKNOWN_ERROR, 404);
  if (image.size > STICKER_MAX_BYTES) {
    await reject(
      key,
      new ApiError(ErrorCode.INVALID_BODY, 413, {
        size: `A sticker can’t be larger than ${String(STICKER_MAX_BYTES / 1024)} KB.`,
      }),
    );
  }
  const format = image.format;
  if (format === null || !FORMATS.includes(format)) {
    await reject(
      key,
      new ApiError(ErrorCode.INVALID_BODY, 400, {
        stickerFormat: 'That file isn’t a PNG, WebP or GIF image.',
      }),
    );
  }
  // The dimensions and "moves" come from the start of the file: PNG, GIF and WebP carry them
  // in the header, and an APNG's `acTL` chunk goes before the first `IDAT`.
  const dimensions = image.dimensions;
  if (dimensions === null) {
    await reject(
      key,
      new ApiError(ErrorCode.INVALID_BODY, 400, {
        stickerFormat: 'That image’s size can’t be read.',
      }),
    );
  } else if (!fitsAsSticker(dimensions)) {
    await reject(
      key,
      new ApiError(ErrorCode.STICKER_TOO_BIG, 400, {
        width: dimensions.width,
        height: dimensions.height,
        max: STICKER_MAX_SIDE,
      }),
    );
  }
  const animated = image.animated;

  // First the file in its place and then the row: a row without an image would look broken
  // in messages; an image without a row (if what's below fails) is deleted right here.
  const finalKey = stickerKey(id);
  await promotePendingImage(key, finalKey, image);
  let row: StickerRow | undefined;
  try {
    row = await db.transaction(async (tx) => {
      await tx
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, guildId))
        .limit(1)
        .for('update');

      const { has, max } = await quotaOf(guildId, tx);
      if (has >= max) full(max);

      // `name` is citext: "Cat" and "cat" are the same.
      const [duplicate] = await tx
        .select({ id: schema.guildStickers.id })
        .from(schema.guildStickers)
        .where(and(eq(schema.guildStickers.guildId, guildId), eq(schema.guildStickers.name, name)))
        .limit(1);
      if (duplicate) throw new ApiError(ErrorCode.STICKER_NAME_TAKEN, 400, { name });

      const [created] = await tx
        .insert(schema.guildStickers)
        .values({ id, guildId, name, emoji, description, animated, userId })
        .returning();
      return created;
    });
  } catch (error) {
    await deleteObject(finalKey).catch(() => undefined);
    throw error;
  }
  // If it fails, the `pending/` lifecycle rule removes it tomorrow.
  await deleteObject(key).catch(() => undefined);

  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  const [sticker] = await withAuthor([row]);
  if (!sticker) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return sticker;
}

/** A server's stickers with who uploaded them, oldest to newest (Settings › Stickers). */
export async function stickersWithAuthor(guildId: bigint): Promise<StickerWithAuthor[]> {
  const rows = await db
    .select()
    .from(schema.guildStickers)
    .where(eq(schema.guildStickers.guildId, guildId))
    .orderBy(schema.guildStickers.id)
    .limit(MAX_STICKERS_PER_SERVER * 2);
  return withAuthor(rows);
}

async function guildSticker(guildId: bigint, stickerId: bigint): Promise<StickerRow> {
  const [row] = await db
    .select()
    .from(schema.guildStickers)
    .where(and(eq(schema.guildStickers.id, stickerId), eq(schema.guildStickers.guildId, guildId)))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_STICKER, 404);
  return row;
}

/** What changes when editing one: what's sent, and nothing else. */
export interface StickerChange {
  readonly name?: string | undefined;
  readonly emoji?: string | undefined;
  readonly description?: string | null | undefined;
}

/**
 * Changes its name, emoji or description. The messages that carry it show the new ones: the
 * message stores only the id. Returns how it was (for the audit log) and how it ends up.
 */
export async function editSticker(
  guildId: bigint,
  stickerId: bigint,
  change: StickerChange,
): Promise<{ readonly previous: StickerRow; readonly sticker: StickerWithAuthor }> {
  const before = await guildSticker(guildId, stickerId);
  const updated: StickerRow = {
    ...before,
    ...(change.name === undefined ? {} : { name: change.name }),
    ...(change.emoji === undefined ? {} : { emoji: change.emoji }),
    ...(change.description === undefined ? {} : { description: change.description }),
  };
  if (updated.name !== before.name) {
    const [duplicate] = await db
      .select({ id: schema.guildStickers.id })
      .from(schema.guildStickers)
      .where(
        and(eq(schema.guildStickers.guildId, guildId), eq(schema.guildStickers.name, updated.name)),
      )
      .limit(1);
    // Changing only the case of the same sticker is fine.
    if (duplicate && duplicate.id !== stickerId) {
      throw new ApiError(ErrorCode.STICKER_NAME_TAKEN, 400, { name: updated.name });
    }
  }
  if (
    updated.name !== before.name ||
    updated.emoji !== before.emoji ||
    updated.description !== before.description
  ) {
    await db
      .update(schema.guildStickers)
      .set({ name: updated.name, emoji: updated.emoji, description: updated.description })
      .where(eq(schema.guildStickers.id, stickerId));
  }
  const [sticker] = await withAuthor([updated]);
  if (!sticker) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return { previous: before, sticker };
}

/**
 * Deletes it, with its image. The messages that carried it keep their placeholder
 * ("Sticker deleted"): when reading them, their sticker is no longer there.
 */
export async function deleteSticker(guildId: bigint, stickerId: bigint): Promise<StickerRow> {
  const row = await guildSticker(guildId, stickerId);
  await db.delete(schema.guildStickers).where(eq(schema.guildStickers.id, stickerId));
  await deleteObject(stickerKey(stickerId)).catch(() => undefined);
  return row;
}

/** When deleting a server: its stickers' images (the rows go with it, in cascade). */
export async function deleteStickerImages(guildId: bigint): Promise<void> {
  const rows = await db
    .select({ id: schema.guildStickers.id })
    .from(schema.guildStickers)
    .where(eq(schema.guildStickers.guildId, guildId))
    .limit(MAX_STICKERS_PER_SERVER * 2);
  await deleteObjects(rows.map((f) => stickerKey(f.id))).catch(() => undefined);
}

/** The whole list to the whole server (`GUILD_STICKERS_UPDATE`, docs/03). */
export async function announceStickers(guildId: bigint): Promise<void> {
  const rows = await db
    .select({
      id: schema.guildStickers.id,
      name: schema.guildStickers.name,
      emoji: schema.guildStickers.emoji,
      animated: schema.guildStickers.animated,
    })
    .from(schema.guildStickers)
    .where(eq(schema.guildStickers.guildId, guildId))
    .orderBy(schema.guildStickers.id)
    .limit(MAX_STICKERS_PER_SERVER * 2);
  const stickers: ServerSticker[] = rows.map((f) => ({
    id: f.id.toString(),
    name: f.name,
    emoji: f.emoji,
    animated: f.animated,
  }));
  await publishToGuild(guildId, GatewayEvent.GUILD_STICKERS_UPDATE, {
    guildId: guildId.toString(),
    stickers,
  });
}

/** How a sticker travels in a message (docs/03): just enough to render it and its alt text. */
export function toMessageSticker(row: {
  readonly id: bigint;
  readonly name: string;
  readonly description: string | null;
  readonly animated: boolean;
}): MessageSticker {
  return {
    id: row.id.toString(),
    name: row.name,
    description: row.description,
    animated: row.animated,
  };
}

/**
 * The sticker someone wants to send, if they can: it has to be from a server they're in (in
 * any channel, DM or group, like emojis). Otherwise, 404 `6091` and the message doesn't go
 * out. One query, by the primary key of `guild_stickers` and that of `guild_members`.
 */
export async function sendableSticker(userId: bigint, stickerId: bigint): Promise<MessageSticker> {
  const [row] = await db
    .select({
      id: schema.guildStickers.id,
      name: schema.guildStickers.name,
      description: schema.guildStickers.description,
      animated: schema.guildStickers.animated,
    })
    .from(schema.guildStickers)
    .innerJoin(
      schema.guildMembers,
      and(
        eq(schema.guildMembers.guildId, schema.guildStickers.guildId),
        eq(schema.guildMembers.userId, userId),
      ),
    )
    .where(eq(schema.guildStickers.id, stickerId))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_STICKER, 404);
  return toMessageSticker(row);
}

/**
 * Some messages' stickers, as they are now (by the primary key): those that no longer exist
 * don't show up, and their message carries `sticker: null`.
 */
export async function stickersById(
  ids: readonly bigint[],
): Promise<ReadonlyMap<bigint, MessageSticker>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.guildStickers.id,
      name: schema.guildStickers.name,
      description: schema.guildStickers.description,
      animated: schema.guildStickers.animated,
    })
    .from(schema.guildStickers)
    .where(inArray(schema.guildStickers.id, unique))
    .limit(unique.length);
  return new Map(rows.map((row) => [row.id, toMessageSticker(row)]));
}

/**
 * A message's sticker by the message's id, without having its row yet: when editing it
 * runs alongside the `UPDATE` (the rest that comes with the message, too), so it doesn't
 * add a round trip. A message without a sticker finds nothing. By the primary key of
 * `messages` and that of `guild_stickers`.
 */
export async function messageStickerOf(
  messageId: bigint,
): Promise<ReadonlyMap<bigint, MessageSticker>> {
  const rows = await db
    .select({
      id: schema.guildStickers.id,
      name: schema.guildStickers.name,
      description: schema.guildStickers.description,
      animated: schema.guildStickers.animated,
    })
    .from(schema.guildStickers)
    .where(
      inArray(
        schema.guildStickers.id,
        db
          .select({ id: schema.messages.stickerId })
          .from(schema.messages)
          .where(eq(schema.messages.id, messageId))
          .limit(1),
      ),
    )
    .limit(1);
  return new Map(rows.map((row) => [row.id, toMessageSticker(row)]));
}

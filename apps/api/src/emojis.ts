/**
 * Servers' custom emojis (docs/02, server emojis; October 2026).
 *
 * Uploading them goes the way of identity images (avatars.ts): a presigned URL with the
 * type and the size, the file straight to storage under `pending/`, and when creating
 * the emoji what was really uploaded is checked (magic bytes, never the extension)
 * and copied to its place. Its place is `emojis/<id>`, without server or
 * extension: the id is enough to render it, so an emoji shows in any channel and any DM.
 *
 * Using them is free and anywhere (only uploading counts against the server's plan): whoever is in a server can use its
 * emojis in other servers and in DMs. What's checked on send is that, that the emoji is
 * from a server the writer is in; otherwise it stays as `:name:` (like Discord).
 */
import { and, count, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  EMOJI_MAX_BYTES,
  MAX_EMOJIS_PER_SERVER,
  emojiKey,
  emojiWireForm,
  generate,
  getEntitlements,
  parseCustomEmojis,
  replaceCustomEmojis,
  reactionText,
  type EmojiWithAuthor,
  type ServerEmoji,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToGuild } from './gateway.js';
import { contentTypeOf, extensionOf, type ImageFormat } from './image.js';
import { pixelsError, promotePendingImage, readPendingImage } from './pending-image.js';
import { toPublicUser } from './serializers.js';
import {
  PENDING_PREFIX,
  pendingRest,
  createUploadUrl,
  deleteObject,
  deleteObjects,
} from './storage.js';

/** What's uploaded and not yet created: `pending/emojis/<guildId>/<id>.<ext>`. */
export function pendingEmojiPrefix(guildId: bigint): string {
  return `${PENDING_PREFIX}emojis/${guildId.toString()}/`;
}

const FORMATS: readonly ImageFormat[] = ['png', 'jpeg', 'webp', 'gif'];

/**
 * The longest side of an emoji, in pixels (docs/09, uploads): it's painted at 48 at most,
 * and many of them at once, so a huge one only costs every client memory.
 */
const EMOJI_MAX_SIDE = 1024;

/** That the guild exists and is a server (DMs and groups have no emojis), or 404. */
export async function assertServerGuild(guildId: bigint): Promise<void> {
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
}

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
      .from(schema.guildEmojis)
      .where(eq(schema.guildEmojis.guildId, guildId)),
  ]);
  return { has: tally?.n ?? 0, max: getEntitlements(guild ?? null).maxEmojis };
}

/**
 * Full: the ones its tier allows are already there. When the tier drops none are deleted
 * (docs/06), so it can have more than the cap: then no other is uploaded until it's below.
 */
function full(max: number): never {
  throw new ApiError(ErrorCode.EMOJI_LIMIT_REACHED, 403, { max });
}

/**
 * Where a new emoji's image goes up (`pending/emojis/<guild>/<id>.<ext>`), if one still fits:
 * the key `createEmoji` takes. Through a presigned URL (the app) or written by the API (a bot's
 * data URI, 0.0.27).
 */
export async function reserveEmojiKey(guildId: bigint, format: ImageFormat): Promise<string> {
  const { has, max } = await quotaOf(guildId);
  if (has >= max) full(max);
  return `${pendingEmojiPrefix(guildId)}${generate().toString()}.${extensionOf(format)}`;
}

export interface EmojiUpload {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
}

/**
 * The URL to upload a new emoji's image. With the format and the size signed: storage
 * rejects another type or another size. If none fits anymore, it isn't even requested.
 */
export async function createEmojiUpload(
  guildId: bigint,
  format: ImageFormat,
  size: number,
): Promise<EmojiUpload> {
  const key = await reserveEmojiKey(guildId, format);
  return {
    key,
    uploadUrl: await createUploadUrl(key, contentTypeOf(format), { contentLength: size }),
    maxBytes: EMOJI_MAX_BYTES,
  };
}

/** What's returned of an emoji in settings: with who uploaded it. */
async function withAuthor(
  rows: readonly (typeof schema.guildEmojis.$inferSelect)[],
): Promise<EmojiWithAuthor[]> {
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
      animated: row.animated,
      user: author ? toPublicUser(author) : null,
      createdAt: row.createdAt.toISOString(),
    };
  });
}

/**
 * Creates the emoji with what was uploaded. The key has to be exactly the one the server
 * gave for this server (otherwise, 403: nobody claims what someone else uploaded), the
 * file has to weigh what's allowed and really be one of the accepted images. Whether it
 * moves, the file itself says.
 *
 * The cap and the name are checked with the server's row locked: two uploads at once
 * can't go over the cap nor repeat a name.
 */
export async function createEmoji(input: {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly name: string;
  readonly key: string;
}): Promise<EmojiWithAuthor> {
  const { guildId, userId, name, key } = input;
  // Under `pending/` (storage.ts).
  const rest = pendingRest(key, `emojis/${guildId.toString()}/`);
  const shape = rest === null ? null : /^(\d{1,20})\.(?:png|jpg|webp|gif)$/.exec(rest);
  const idText = shape?.[1];
  if (idText === undefined) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
  const id = BigInt(idText);

  // Read once and bound to that version (pending-image.ts; docs/09, uploads).
  const image = await readPendingImage(key);
  if (!image) throw new ApiError(ErrorCode.UNKNOWN_ERROR, 404);
  if (image.size > EMOJI_MAX_BYTES) {
    await deleteObject(key);
    throw new ApiError(ErrorCode.INVALID_BODY, 413, {
      size: `An emoji can’t be larger than ${String(EMOJI_MAX_BYTES / 1024)} KB.`,
    });
  }
  const format = image.format;
  if (format === null || !FORMATS.includes(format)) {
    await deleteObject(key);
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      format: 'That file isn’t a supported image.',
    });
  }
  const tooBig = pixelsError(image, EMOJI_MAX_SIDE);
  if (tooBig) {
    await deleteObject(key);
    throw tooBig;
  }
  const animated = image.animated;

  // First the file in its place and then the row: a row without an image would look broken
  // in messages; an image without a row (if what's below fails) is deleted right here.
  const finalKey = emojiKey(id);
  await promotePendingImage(key, finalKey, image);
  try {
    await db.transaction(async (tx) => {
      await tx
        .select({ id: schema.guilds.id })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, guildId))
        .limit(1)
        .for('update');

      const { has, max } = await quotaOf(guildId, tx);
      if (has >= max) full(max);

      // `name` is citext: `Gato` and `gato` are the same.
      const [duplicate] = await tx
        .select({ id: schema.guildEmojis.id })
        .from(schema.guildEmojis)
        .where(and(eq(schema.guildEmojis.guildId, guildId), eq(schema.guildEmojis.name, name)))
        .limit(1);
      if (duplicate) throw new ApiError(ErrorCode.EMOJI_NAME_TAKEN, 400, { name });

      await tx.insert(schema.guildEmojis).values({ id, guildId, name, animated, userId });
    });
  } catch (error) {
    await deleteObject(finalKey).catch(() => undefined);
    throw error;
  }
  // If it fails, the `pending/` lifecycle rule removes it tomorrow.
  await deleteObject(key).catch(() => undefined);

  const [row] = await db
    .select()
    .from(schema.guildEmojis)
    .where(eq(schema.guildEmojis.id, id))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  const [emoji] = await withAuthor([row]);
  if (!emoji) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return emoji;
}

/** A server's emojis with who uploaded them, oldest to newest (Settings › Emojis). */
export async function emojisWithAuthor(guildId: bigint): Promise<EmojiWithAuthor[]> {
  const rows = await db
    .select()
    .from(schema.guildEmojis)
    .where(eq(schema.guildEmojis.guildId, guildId))
    .orderBy(schema.guildEmojis.id)
    .limit(MAX_EMOJIS_PER_SERVER * 2);
  return withAuthor(rows);
}

async function guildEmoji(
  guildId: bigint,
  emojiId: bigint,
): Promise<typeof schema.guildEmojis.$inferSelect> {
  const [row] = await db
    .select()
    .from(schema.guildEmojis)
    .where(and(eq(schema.guildEmojis.id, emojiId), eq(schema.guildEmojis.guildId, guildId)))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_EMOJI, 404);
  return row;
}

/**
 * Renames it. Old messages keep the previous name in their text (`<:old:id>`), and still
 * look the same: the image comes from the id.
 */
export async function renameEmoji(
  guildId: bigint,
  emojiId: bigint,
  name: string,
): Promise<{ readonly previous: string; readonly emoji: EmojiWithAuthor }> {
  const row = await guildEmoji(guildId, emojiId);
  if (row.name !== name) {
    const [duplicate] = await db
      .select({ id: schema.guildEmojis.id })
      .from(schema.guildEmojis)
      .where(and(eq(schema.guildEmojis.guildId, guildId), eq(schema.guildEmojis.name, name)))
      .limit(1);
    // Changing only the case of the same emoji is fine.
    if (duplicate && duplicate.id !== emojiId) {
      throw new ApiError(ErrorCode.EMOJI_NAME_TAKEN, 400, { name });
    }
    await db.update(schema.guildEmojis).set({ name }).where(eq(schema.guildEmojis.id, emojiId));
  }
  const [emoji] = await withAuthor([{ ...row, name }]);
  if (!emoji) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return { previous: row.name, emoji };
}

/**
 * Deletes it, with its image. Where it was already used it stays as `:name:` (the client
 * renders it that way when the image doesn't load), and the reactions with it keep their
 * name, without an image.
 */
export async function deleteEmoji(guildId: bigint, emojiId: bigint): Promise<string> {
  const row = await guildEmoji(guildId, emojiId);
  await db.delete(schema.guildEmojis).where(eq(schema.guildEmojis.id, emojiId));
  await deleteObject(emojiKey(emojiId)).catch(() => undefined);
  return row.name;
}

/** When deleting a server: its emojis' images (the rows go with it, in cascade). */
export async function deleteEmojiImages(guildId: bigint): Promise<void> {
  const rows = await db
    .select({ id: schema.guildEmojis.id })
    .from(schema.guildEmojis)
    .where(eq(schema.guildEmojis.guildId, guildId))
    .limit(MAX_EMOJIS_PER_SERVER * 2);
  await deleteObjects(rows.map((f) => emojiKey(f.id))).catch(() => undefined);
}

/** The whole list to the whole server (`GUILD_EMOJIS_UPDATE`, docs/03). */
export async function announceEmojis(guildId: bigint): Promise<void> {
  const rows = await db
    .select({
      id: schema.guildEmojis.id,
      name: schema.guildEmojis.name,
      animated: schema.guildEmojis.animated,
    })
    .from(schema.guildEmojis)
    .where(eq(schema.guildEmojis.guildId, guildId))
    .orderBy(schema.guildEmojis.id)
    .limit(MAX_EMOJIS_PER_SERVER * 2);
  const emojis: ServerEmoji[] = rows.map((f) => ({
    id: f.id.toString(),
    name: f.name,
    animated: f.animated,
  }));
  await publishToGuild(guildId, GatewayEvent.GUILD_EMOJIS_UPDATE, {
    guildId: guildId.toString(),
    emojis,
  });
}

/**
 * Of those emojis, the ones someone can use: those from the servers they're in. With
 * their name and whether they move as stored.
 *
 * One query: by the primary key of `guild_emojis` and that of `guild_members`.
 */
export async function usableEmojis(
  userId: bigint,
  ids: readonly bigint[],
): Promise<Map<string, { readonly name: string; readonly animated: boolean }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.guildEmojis.id,
      name: schema.guildEmojis.name,
      animated: schema.guildEmojis.animated,
    })
    .from(schema.guildEmojis)
    .innerJoin(
      schema.guildMembers,
      and(
        eq(schema.guildMembers.guildId, schema.guildEmojis.guildId),
        eq(schema.guildMembers.userId, userId),
      ),
    )
    .where(inArray(schema.guildEmojis.id, [...ids]))
    .limit(ids.length);
  return new Map(rows.map((f) => [f.id.toString(), { name: f.name, animated: f.animated }]));
}

/**
 * A message's text with its custom emojis checked: those from servers the writer is in
 * stay (with the real name and "moves"), and the rest become `:name:`, like in Discord.
 * What's inside code isn't touched.
 */
export async function resolveAuthorEmojis(authorId: bigint, content: string): Promise<string> {
  const found = parseCustomEmojis(content);
  if (found.length === 0) return content;
  const usable = await usableEmojis(
    authorId,
    found.map((e) => BigInt(e.id)),
  );
  return replaceCustomEmojis(content, (emoji) => {
    const stored = usable.get(emoji.id);
    return stored
      ? emojiWireForm({ id: emoji.id, name: stored.name, animated: stored.animated })
      : `:${emoji.name}:`;
  });
}

/**
 * The reaction with a custom emoji, as it's stored. If the message already has one with
 * that emoji (even if it was named differently when it was added), it adds to that one:
 * that way a renamed emoji doesn't split its reaction in two, and anyone can join one
 * that's already there even if they're not in the emoji's server (like pressing someone
 * else's in Discord). To add it first, one has to be able to use it: be in its server.
 */
export async function customEmojiReaction(
  messageId: bigint,
  userId: bigint,
  emoji: { readonly id: string },
): Promise<string> {
  const present = await db
    .selectDistinct({ emoji: schema.reactions.emoji })
    .from(schema.reactions)
    .where(eq(schema.reactions.messageId, messageId))
    .limit(200);
  const alreadyThere = present.find((r) => r.emoji.endsWith(`:${emoji.id}`));
  if (alreadyThere) return alreadyThere.emoji;

  const stored = (await usableEmojis(userId, [BigInt(emoji.id)])).get(emoji.id);
  if (!stored) throw new ApiError(ErrorCode.UNKNOWN_EMOJI, 404);
  return reactionText({ id: emoji.id, name: stored.name, animated: stored.animated });
}

/**
 * Servers' own stickers (docs/02, server stickers; 24
 * October 2026). Modelled on server emojis (emojis.ts).
 *
 * A sticker is an image (PNG, APNG, GIF or WebP, still or animated) of 320 × 320 at most,
 * with a name, a related emoji (to search and suggest it) and an optional description,
 * which is its alt text. A message carries **one** at most, by its id
 * (`messages.sticker_id`): the API fills it in when reading, so a renamed sticker shows its
 * new name and a deleted one leaves the "Sticker deleted" gap.
 *
 * The image lives in `stickers/<id>` of the storage: the id is enough to paint it, in any
 * channel and in any DM, even if the viewer isn't in the sticker's server.
 */
import { z } from 'zod';

import { isUnicodeEmoji, graphemesOf } from './emojis.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

/** No line breaks or control characters: it's painted as a line of text. */
const NO_CONTROL = /^[^\p{Cc}]*$/u;

/**
 * The name: 2 to 30 characters, in any language (with spaces, like in Discord), without the
 * spaces at the ends. Unique in its server ignoring case.
 */
export const STICKER_NAME_MIN_LENGTH = 2;
export const STICKER_NAME_MAX_LENGTH = 30;
export const stickerNameSchema = z
  .string()
  .trim()
  .min(STICKER_NAME_MIN_LENGTH, { message: 'A sticker name is 2 to 30 characters.' })
  .max(STICKER_NAME_MAX_LENGTH, { message: 'A sticker name is 2 to 30 characters.' })
  .regex(NO_CONTROL, { message: 'That name has characters that can’t be displayed.' });

/**
 * The description, which is the image's alt text (what a screen reader reads): optional,
 * up to 100 characters in one line. Empty means not having one (`null`).
 */
export const STICKER_DESCRIPTION_MAX_LENGTH = 100;
export const stickerDescriptionSchema = z
  .string()
  .trim()
  .max(STICKER_DESCRIPTION_MAX_LENGTH, {
    message: 'A sticker description is up to 100 characters.',
  })
  .regex(NO_CONTROL, { message: 'That description has characters that can’t be displayed.' })
  .transform((text) => (text === '' ? null : text));

/**
 * The related emoji: **one** Unicode emoji (with its skin tone or its sequence), like
 * Discord's tags. It's used to find it in the picker ("😂" finds the laughing ones).
 */
export const stickerEmojiSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .refine(
    (text) => {
      const graphemes = graphemesOf(text);
      return graphemes.length === 1 && isUnicodeEmoji(graphemes[0] ?? '');
    },
    { message: 'A sticker’s emoji is a single emoji.' },
  );

/**
 * 512 KB per sticker: an APNG or a GIF of 320 px and a few seconds fits, and it's what it
 * weighs every time someone sees it (docs/06: whatever costs bandwidth has a cap from day
 * one). Discord also stops at 512 KB.
 */
export const STICKER_MAX_BYTES = 512 * 1024;

/**
 * The longest side, in pixels: 320, Discord's. The API **rejects** anything above (it reads
 * it from the file's header). The web shrinks a still image that's above before uploading;
 * an animated one can't be shrunk in the browser without losing the motion, so it warns.
 */
export const STICKER_MAX_SIDE = 320;

/** The best tier's cap: reads use it as LIMIT. Each server's, in `getEntitlements`. */
export const MAX_STICKERS_PER_SERVER = 30;

/** PNG (also APNG), WebP or GIF; whether it moves is said by the file, not the format. No JPEG. */
export const stickerFormatSchema = z.enum(['png', 'webp', 'gif']);
export type StickerFormat = z.infer<typeof stickerFormatSchema>;

/** Requesting the upload: the format and the size, which is signed in the URL (docs/09). */
export const createStickerUploadSchema = z.object({
  format: stickerFormatSchema,
  size: z.number().int().min(1).max(STICKER_MAX_BYTES),
});

/** Creating the sticker with what was uploaded: its fields and the key the server gave. */
export const createStickerSchema = z.object({
  name: stickerNameSchema,
  emoji: stickerEmojiSchema,
  description: stickerDescriptionSchema.optional(),
  key: z.string().min(1).max(200),
});

/** Changing the name, the emoji or the description (`""` or `null` removes it). At least one. */
export const updateStickerSchema = z
  .object({
    name: stickerNameSchema.optional(),
    emoji: stickerEmojiSchema.optional(),
    description: stickerDescriptionSchema.nullable().optional(),
  })
  .refine(
    (change) =>
      change.name !== undefined || change.emoji !== undefined || change.description !== undefined,
    { message: 'Nothing to change.' },
  );

/**
 * A sticker as the client needs it to use it: in the `READY`, in every `GUILD_CREATE` and in
 * `GUILD_STICKERS_UPDATE`. Just enough, like emojis (docs/03, stickers): the description,
 * who uploaded it and when are fetched in the settings.
 */
export const serverStickerSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  emoji: z.string(),
  animated: z.boolean(),
});

/** In Server settings › Stickers: also the description and who uploaded it. */
export const stickerWithAuthorSchema = serverStickerSchema.extend({
  guildId: snowflakeSchema,
  description: z.string().nullable(),
  user: publicUserSchema.nullable(),
  createdAt: z.string(),
});

/**
 * A message's sticker, as it is now: what's needed to paint it (the image comes from the id)
 * and its alt text. It doesn't carry the server: it looks the same whether the viewer is in it or not.
 */
export const messageStickerSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  description: z.string().nullable(),
  animated: z.boolean(),
});

export type ServerSticker = z.infer<typeof serverStickerSchema>;
export type StickerWithAuthor = z.infer<typeof stickerWithAuthorSchema>;
export type MessageSticker = z.infer<typeof messageStickerSchema>;

/** Where the image lives in the storage: only by its id, without server or extension. */
export function stickerKey(id: string | bigint): string {
  return `stickers/${id.toString()}`;
}

/** The image's URL: the storage's public base (`R2_PUBLIC_BASE_URL`) and its key. */
export function stickerUrl(base: string, id: string): string {
  return `${base.replace(/\/+$/, '')}/${stickerKey(id)}`;
}

/** Whether those dimensions fit (the longest side, 320 at most). */
export function fitsAsSticker(size: { readonly width: number; readonly height: number }): boolean {
  return (
    size.width > 0 &&
    size.height > 0 &&
    size.width <= STICKER_MAX_SIDE &&
    size.height <= STICKER_MAX_SIDE
  );
}

/**
 * The dimensions for a still image to fit (the web shrinks it before uploading): the longest
 * side to 320, without distorting it. One that already fits stays as it is.
 */
export function stickerFitSize(size: { readonly width: number; readonly height: number }): {
  readonly width: number;
  readonly height: number;
} {
  const side = Math.max(size.width, size.height);
  if (side <= STICKER_MAX_SIDE) return { width: size.width, height: size.height };
  const scale = STICKER_MAX_SIDE / side;
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

/**
 * The stickers that match the search, for the picker: by emoji (exact) or by name (first the
 * ones that start like that, then the ones that contain it), ignoring case and accents.
 */
export function searchStickers<T extends { readonly name: string; readonly emoji: string }>(
  stickers: readonly T[],
  query: string,
): T[] {
  const q = stripAccents(query.trim());
  if (q === '') return [...stickers];
  const byEmoji: T[] = [];
  const prefixed: T[] = [];
  const containing: T[] = [];
  for (const sticker of stickers) {
    const name = stripAccents(sticker.name);
    if (sticker.emoji === query.trim()) byEmoji.push(sticker);
    else if (name.startsWith(q)) prefixed.push(sticker);
    else if (name.includes(q)) containing.push(sticker);
  }
  return [...byEmoji, ...prefixed, ...containing];
}

function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

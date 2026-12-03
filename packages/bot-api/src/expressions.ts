/**
 * A server's emojis and stickers through `/api/v10` (Klang 0.0.27, U12; docs/12, 12.9, "El bloque
 * 6"): what a bot sends, validated and in Klang's terms, and the objects it reads back.
 *
 * - **Emojis**: Discord's name rules are Klang's (2-32 letters, digits or `_`). The image comes in
 *   the JSON as a data URI, as Discord takes it; its real type is checked by the API on the bytes
 *   (magic bytes), never on what the URI says. Klang's emojis are for everyone in the server: a
 *   non-empty `roles` is refused rather than ignored.
 * - **Stickers**: changing the name, the description and the `tags`, which in Klang are **one**
 *   emoji (the sticker's, the picker's search). Tags that aren't one emoji are accepted and leave
 *   the emoji as it was: discord.py's `sticker.edit` sends the emoji's Unicode name
 *   (`GRINNING_FACE`), and Klang can't turn a name back into its emoji.
 * - **Creating a sticker** (0.0.28, U6): Discord's form (`name`, `description`, `tags` and the
 *   `file`), read by the API. Klang needs one emoji per sticker: `tags` that are one emoji give it;
 *   anything else (a name, a custom emoji) gives `STICKER_FALLBACK_EMOJI`, which the bot or the
 *   server's managers can change later.
 */
import {
  emojiNameSchema,
  stickerDescriptionSchema,
  stickerEmojiSchema,
  stickerNameSchema,
  type EmojiWithAuthor,
  type StickerWithAuthor,
} from '@klang/shared';
import type { APIEmoji, APISticker } from 'discord-api-types/v10';
import { z } from 'zod';

import { toApiEmoji, toApiSticker } from './guilds.js';
import { toApiUser } from './users.js';

/** The media types Discord's image data takes; the bytes decide in the end. */
const IMAGE_DATA = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** How many bytes a base64 text holds, without decoding it. */
function base64Bytes(text: string): number {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

/**
 * Discord's "image data": `data:image/png;base64,…`. → the base64 text alone, if it holds no more
 * than `maxBytes` (checked before decoding anything).
 */
export function imageDataSchema(maxBytes: number) {
  return z.string().transform((text, context) => {
    const match = IMAGE_DATA.exec(text);
    const base64 = match?.[1];
    if (base64 === undefined) {
      context.addIssue({
        code: 'custom',
        message: 'An image is a data URI: data:image/png;base64,… (PNG, JPEG, GIF or WebP).',
      });
      return z.NEVER;
    }
    if (base64Bytes(base64) > maxBytes) {
      context.addIssue({
        code: 'custom',
        message: `The image can’t be larger than ${String(maxBytes / 1024)} KB.`,
      });
      return z.NEVER;
    }
    return base64;
  });
}

/** Klang's emojis can't be kept to some roles: only an empty list (or none) is accepted. */
const noRolesSchema = z
  .array(z.unknown())
  .max(0, { message: 'Klang’s emojis are for everyone in the server: no role restrictions.' })
  .nullish();

/** `POST /guilds/{id}/emojis`. `image` holds the base64 of the file. */
export function createEmojiBodySchema(maxBytes: number) {
  return z.object({
    name: emojiNameSchema,
    image: imageDataSchema(maxBytes),
    roles: noRolesSchema,
  });
}

/** `PATCH /guilds/{id}/emojis/{emoji}`: the name (the only thing an emoji has to change). */
export const modifyEmojiBodySchema = z.object({
  name: emojiNameSchema.optional(),
  roles: noRolesSchema,
});

/**
 * `PATCH /guilds/{id}/stickers/{sticker}`: the name, the description (`""` or `null` removes it)
 * and the `tags`, if they're one emoji (anything else is ignored, above). What isn't sent stays.
 */
export const modifyStickerBodySchema = z
  .object({
    name: stickerNameSchema.optional(),
    description: stickerDescriptionSchema.nullish(),
    tags: z.string().max(200).optional(),
  })
  .transform((body) => ({
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.description === undefined ? {} : { description: body.description }),
    ...(body.tags === undefined || !stickerEmojiSchema.safeParse(body.tags).success
      ? {}
      : { emoji: body.tags.trim() }),
  }));

/**
 * The emoji a sticker created by a bot gets when its `tags` aren't one emoji: Klang needs one
 * (the sticker picker's search), and can't read it from a name such as `GRINNING_FACE` (which
 * discord.py's `sticker.edit` sends; its `create_sticker` sends the emoji itself).
 */
export const STICKER_FALLBACK_EMOJI = '🙂';

/**
 * The text fields of `POST /guilds/{id}/stickers` (a `multipart/form-data` form, as Discord's):
 * the name, the description (`""` is none) and the `tags`, as Klang's emoji.
 */
export const createStickerFormSchema = z
  .object({
    name: stickerNameSchema,
    description: stickerDescriptionSchema.nullish(),
    tags: z.string().max(200),
  })
  .transform((form) => ({
    name: form.name,
    description: form.description ?? null,
    emoji: stickerEmojiSchema.safeParse(form.tags).success
      ? form.tags.trim()
      : STICKER_FALLBACK_EMOJI,
  }));

/**
 * An emoji as `GET /guilds/{id}/emojis` gives it: with who uploaded it only to whoever manages
 * the server's emojis, as Discord does.
 */
export function toApiGuildEmoji(emoji: EmojiWithAuthor, withUser: boolean): APIEmoji {
  const converted = toApiEmoji(emoji);
  return withUser && emoji.user !== null
    ? { ...converted, user: toApiUser(emoji.user) }
    : converted;
}

/** A server sticker with its description, and who uploaded it if the bot manages them. */
export function toApiGuildSticker(sticker: StickerWithAuthor, withUser: boolean): APISticker {
  const converted: APISticker = {
    ...toApiSticker(sticker.guildId, sticker),
    description: sticker.description,
  };
  return withUser && sticker.user !== null
    ? { ...converted, user: toApiUser(sticker.user) }
    : converted;
}

/**
 * Server emojis on the client (docs/02, server emojis).
 *
 * To paint one its id is enough: the image is at `emojis/<id>` on the CDN. To use them (the
 * picker, the composer's autocomplete) we need those of **your** servers, which arrive with
 * each server in the `READY` and are kept up to date with `GUILD_EMOJIS_UPDATE`.
 */
import { EMOJI_MAX_BYTES, emojiUrl, type EmojiWithAuthor } from '@klang/shared';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { api } from './api.js';
import { CDN_URL } from './env.js';

/** The URL of a server emoji's image. */
export function customEmojiUrl(id: string): string {
  return emojiUrl(CDN_URL, id);
}

export {
  convertTypedEmojis,
  reactionFor,
  searchEmojis,
  serversWithEmojis,
  useMyServersEmojis,
  type EmojiMatch,
  type PickedEmoji,
  type ServerEmojis,
} from '@klang/client/emojis';

// --- Server settings › Emojis ---

/** What a file's format says, if it's an image we accept. */
const FORMATS: Record<string, 'png' | 'jpeg' | 'webp' | 'gif'> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export class EmojiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmojiError';
  }
}

/**
 * The name proposed for a file: its name without extension, with what isn't valid replaced
 * by `_` and cut to 32. If it ends up with fewer than two letters, `emoji`.
 */
export function emojiNameFromFile(fileName: string): string {
  const base = fileName
    .replace(/\.[^.]+$/, '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return base.length >= 2 ? base : 'emoji';
}

/** Checks what the client can know before uploading (the API checks it again). */
export function checkEmojiFile(file: File): 'png' | 'jpeg' | 'webp' | 'gif' {
  const fileFormat = FORMATS[file.type];
  if (!fileFormat) {
    throw new EmojiError(translate('emojis.errors.format', { ns: 'serverSettings' }));
  }
  if (file.size > EMOJI_MAX_BYTES) {
    throw new EmojiError(
      translate('emojis.errors.tooBig', {
        ns: 'serverSettings',
        size: formatter().fileSize(EMOJI_MAX_BYTES),
      }),
    );
  }
  return fileFormat;
}

interface EmojiUpload {
  readonly uploadUrl: string;
  readonly key: string;
}

/** Uploads an emoji in three steps, like the profile images: request, upload and create. */
export async function uploadEmoji(
  guildId: string,
  file: File,
  name: string,
): Promise<EmojiWithAuthor> {
  const format = checkEmojiFile(file);
  const upload = await api.post<EmojiUpload>(`/api/v1/guilds/${guildId}/emojis/upload`, {
    format,
    size: file.size,
  });
  const response = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': file.type },
    body: file,
  });
  if (!response.ok) {
    throw new EmojiError(translate('emojis.errors.upload', { ns: 'serverSettings' }));
  }
  return api.post<EmojiWithAuthor>(`/api/v1/guilds/${guildId}/emojis`, { name, key: upload.key });
}

export function listEmojis(guildId: string): Promise<EmojiWithAuthor[]> {
  return api.get<EmojiWithAuthor[]>(`/api/v1/guilds/${guildId}/emojis`);
}

export function renameEmoji(
  guildId: string,
  emojiId: string,
  name: string,
): Promise<EmojiWithAuthor> {
  return api.patch<EmojiWithAuthor>(`/api/v1/guilds/${guildId}/emojis/${emojiId}`, { name });
}

export function deleteEmoji(guildId: string, emojiId: string): Promise<void> {
  return api.delete(`/api/v1/guilds/${guildId}/emojis/${emojiId}`);
}

/**
 * Server emojis on the client (docs/02, server emojis).
 *
 * To paint one its id is enough: the image is at `emojis/<id>` on the CDN. To use them (the
 * picker, the composer's autocomplete) we need those of **your** servers, which arrive with
 * each server in the `READY` and are kept up to date with `GUILD_EMOJIS_UPDATE`.
 */
import {
  EMOJI_MAX_BYTES,
  reactionText,
  emojiUrl,
  type EmojiWithAuthor,
  type ServerEmoji,
  type TextEmoji,
  type Message,
  type Server,
} from '@klang/shared';
import { useMemo } from 'react';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { api } from './api.js';
import { CDN_URL } from './env.js';
import { useGatewayStore } from './gateway-store.js';

/** The URL of a server emoji's image. */
export function customEmojiUrl(id: string): string {
  return emojiUrl(CDN_URL, id);
}

/** What is picked in the picker: a Unicode emoji or one from a server. */
export type PickedEmoji =
  { readonly kind: 'unicode'; readonly emoji: string } | ({ readonly kind: 'custom' } & TextEmoji);

/** A server with its emojis, for the picker and the autocomplete. */
export interface ServerEmojis {
  readonly server: Server;
  readonly emojis: readonly ServerEmoji[];
}

/** The servers that have emojis, in the rail's order. */
export function serversWithEmojis(servers: readonly Server[]): ServerEmojis[] {
  return servers.flatMap((server) =>
    server.emojis.length > 0 ? [{ server, emojis: server.emojis }] : [],
  );
}

/**
 * The emojis of all your servers. It subscribes to the whole server list, which only changes
 * when a server changes (not with every message): use it in what opens on demand (the
 * picker, the composer), not in each row.
 */
export function useMyServersEmojis(): readonly ServerEmojis[] {
  const servers = useGatewayStore((state) => state.servers);
  return useMemo(() => serversWithEmojis(servers), [servers]);
}

/** A server emoji found by name, with the name of its server. */
export type EmojiMatch = ServerEmoji & { readonly serverName: string };

/** Those that match what's typed after `:` (by the start, and then inside). */
export function searchEmojis(
  servers: readonly ServerEmojis[],
  query: string,
  limit = 8,
): EmojiMatch[] {
  const q = query.toLowerCase();
  const startWith: EmojiMatch[] = [];
  const contain: EmojiMatch[] = [];
  for (const { server, emojis } of servers) {
    for (const emoji of emojis) {
      const name = emoji.name.toLowerCase();
      if (name.startsWith(q)) startWith.push({ ...emoji, serverName: server.name });
      else if (name.includes(q)) contain.push({ ...emoji, serverName: server.name });
    }
  }
  return [...startWith, ...contain].slice(0, limit);
}

/**
 * The reaction key for a picked emoji. A server one adds to the reaction the message already
 * has with that emoji (even if it was added with another name), which is what the API does
 * too.
 */
export function reactionFor(
  message: Message,
  picked: PickedEmoji,
): { readonly emoji: string; readonly mine: boolean } {
  if (picked.kind === 'unicode') {
    return {
      emoji: picked.emoji,
      mine: message.reactions.some((r) => r.emoji === picked.emoji && r.me),
    };
  }
  const existing = message.reactions.find((r) => r.emoji.endsWith(`:${picked.id}`));
  return existing
    ? { emoji: existing.emoji, mine: existing.me }
    : { emoji: reactionText(picked), mine: false };
}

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

/** What goes between backticks is code: there a `:name:` stays as it is. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** A loose `:name:`: neither inside `<:name:id>` nor stuck to a word (`10:30:45`). */
const TYPED_BY_HAND = /(?<![<\w]):([A-Za-z0-9_]{2,32}):(?!\w)/g;

/**
 * The `:name:`s typed by hand that are emojis of your servers, in their wire form
 * (`<:name:id>`), as Discord does when sending. If two servers have one with the same name,
 * the one higher up the rail wins; the exact name before one with other capitalization.
 */
export function convertTypedEmojis(text: string, servers: readonly ServerEmojis[]): string {
  if (servers.length === 0 || !text.includes(':')) return text;
  const exact = new Map<string, ServerEmoji>();
  const caseless = new Map<string, ServerEmoji>();
  for (const { emojis } of servers) {
    for (const emoji of emojis) {
      if (!exact.has(emoji.name)) exact.set(emoji.name, emoji);
      const key = emoji.name.toLowerCase();
      if (!caseless.has(key)) caseless.set(key, emoji);
    }
  }
  const replace = (piece: string): string =>
    piece.replaceAll(TYPED_BY_HAND, (whole, name: string) => {
      const emoji = exact.get(name) ?? caseless.get(name.toLowerCase());
      return emoji ? `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>` : whole;
    });

  let result = '';
  let from = 0;
  for (const code of text.matchAll(CODE)) {
    result += replace(text.slice(from, code.index)) + code[0];
    from = code.index + code[0].length;
  }
  return result + replace(text.slice(from));
}

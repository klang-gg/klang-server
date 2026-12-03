/**
 * Server stickers on the client (docs/02, server stickers), like the emojis
 * (lib/emojis.ts).
 *
 * To paint one its id is enough: the image is at `stickers/<id>` on the CDN. To send them
 * (the picker) we need those of **your** servers, which arrive with each server in the
 * `READY` and are kept up to date with `GUILD_STICKERS_UPDATE`.
 */
import {
  ANIMATION_PROBE_LENGTH,
  STICKER_MAX_SIDE,
  STICKER_MAX_BYTES,
  STICKER_NAME_MAX_LENGTH,
  STICKER_NAME_MIN_LENGTH,
  fitsAsSticker,
  detectImageFormat,
  isAnimated,
  imageDimensions,
  stickerFitSize,
  stickerUrl,
  type StickerFormat,
  type Server,
  type StickerWithAuthor,
  type ServerSticker,
} from '@klang/shared';
import { useMemo } from 'react';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { api } from './api.js';
import { CDN_URL } from './env.js';
import { useGatewayStore } from './gateway-store.js';

/** The URL of a sticker's image. */
export function stickerImageUrl(id: string): string {
  return stickerUrl(CDN_URL, id);
}

/** A server with its stickers, for the picker. */
export interface ServerStickers {
  readonly server: Server;
  readonly stickers: readonly ServerSticker[];
}

/** The servers that have stickers, in the rail's order. */
export function serversWithStickers(servers: readonly Server[]): ServerStickers[] {
  return servers.flatMap((server) =>
    server.stickers.length > 0 ? [{ server, stickers: server.stickers }] : [],
  );
}

/**
 * The stickers of all your servers. It subscribes to the whole server list, which only
 * changes when a server changes (not with every message): use it in what opens on demand.
 */
export function useMyServersStickers(): readonly ServerStickers[] {
  const servers = useGatewayStore((state) => state.servers);
  return useMemo(() => serversWithStickers(servers), [servers]);
}

// --- Server settings › Stickers ---

export class StickerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StickerError';
  }
}

type ErrorKey = 'format' | 'tooBig' | 'animatedTooBig' | 'scaleDown' | 'upload';

function error(key: ErrorKey, values: Record<string, unknown> = {}): StickerError {
  return new StickerError(translate(`stickers.errors.${key}`, { ns: 'serverSettings', ...values }));
}

/**
 * The name proposed for a file: its name without extension, with `-` and `_` as spaces, cut
 * to 30. If it ends up with fewer than two letters, "Sticker".
 */
export function stickerNameFromFile(fileName: string): string {
  const base = fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[\p{Cc}]/gu, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, STICKER_NAME_MAX_LENGTH)
    .trim();
  return base.length >= STICKER_NAME_MIN_LENGTH ? base : 'Sticker';
}

/** A file ready to upload, with what is known about it. */
export interface StickerFile {
  readonly file: File;
  readonly format: StickerFormat;
  readonly animated: boolean;
  /** Whether it was downscaled to fit in 320 × 320. */
  readonly downscaled: boolean;
}

const FORMATS: readonly StickerFormat[] = ['png', 'webp', 'gif'];

const TYPES: Record<StickerFormat, string> = {
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Downscales a still image so its long side measures 320, as WebP (or PNG if there's no WebP). */
async function downscale(file: File, width: number, height: number): Promise<File> {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw error('scaleDown');
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/webp', 0.92);
    });
    if (!blob) throw error('scaleDown');
    // If the browser can't make WebP, `toBlob` returns a PNG: the type wins.
    const extension = blob.type === 'image/webp' ? 'webp' : 'png';
    return new File([blob], `${file.name.replace(/\.[^.]+$/, '')}.${extension}`, {
      type: blob.type,
    });
  } finally {
    image.close();
  }
}

/**
 * Checks a file before uploading it, looking at its bytes as the API will: that it's PNG
 * (or APNG), WebP or GIF, that it fits in 320 × 320 and weighs 512 KB at most. A bigger still
 * image is downscaled here; an animated one can't be downscaled without losing the motion
 * (it would take a library that understands its frames), so we warn.
 */
export async function prepareStickerFile(file: File): Promise<StickerFile> {
  const head = new Uint8Array(await file.slice(0, ANIMATION_PROBE_LENGTH).arrayBuffer());
  const detected = detectImageFormat(head);
  const format = FORMATS.find((f) => f === detected);
  if (format === undefined) throw error('format');
  const animated = isAnimated(head);
  const size = imageDimensions(head);
  if (size === null) throw error('format');

  let final = file;
  let finalFormat = format;
  let downscaled = false;
  if (!fitsAsSticker(size)) {
    if (animated) throw error('animatedTooBig', { side: STICKER_MAX_SIDE });
    const target = stickerFitSize(size);
    final = await downscale(file, target.width, target.height);
    finalFormat = final.type === 'image/webp' ? 'webp' : 'png';
    downscaled = true;
  }
  if (final.size > STICKER_MAX_BYTES) {
    throw error('tooBig', { size: formatter().fileSize(STICKER_MAX_BYTES) });
  }
  return { file: final, format: finalFormat, animated, downscaled };
}

interface StickerUpload {
  readonly uploadUrl: string;
  readonly key: string;
}

/** Uploads a sticker in three steps, like the emojis: request, upload and create. */
export async function uploadSticker(
  guildId: string,
  file: StickerFile,
  data: { readonly name: string; readonly emoji: string; readonly description: string },
): Promise<StickerWithAuthor> {
  const upload = await api.post<StickerUpload>(`/api/v1/guilds/${guildId}/stickers/upload`, {
    format: file.format,
    size: file.file.size,
  });
  const response = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': TYPES[file.format] },
    body: file.file,
  });
  if (!response.ok) throw error('upload');
  return api.post<StickerWithAuthor>(`/api/v1/guilds/${guildId}/stickers`, {
    ...data,
    key: upload.key,
  });
}

export function listStickers(guildId: string): Promise<StickerWithAuthor[]> {
  return api.get<StickerWithAuthor[]>(`/api/v1/guilds/${guildId}/stickers`);
}

export function editSticker(
  guildId: string,
  stickerId: string,
  change: {
    readonly name?: string;
    readonly emoji?: string;
    readonly description?: string | null;
  },
): Promise<StickerWithAuthor> {
  return api.patch<StickerWithAuthor>(`/api/v1/guilds/${guildId}/stickers/${stickerId}`, change);
}

export function deleteSticker(guildId: string, stickerId: string): Promise<void> {
  return api.delete(`/api/v1/guilds/${guildId}/stickers/${stickerId}`);
}

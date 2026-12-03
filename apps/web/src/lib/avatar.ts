import {
  MAX_AVATAR_BYTES,
  MAX_BANNER_BYTES,
  type Application,
  type GuildMember,
  type ServerMeta,
  type Webhook,
} from '@klang/shared';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { api } from './api.js';
import type { PrivateChannel } from './gateway-store.js';
import type { CurrentUser } from './session.js';

interface AvatarUpload {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
}

/** The API only accepts GIF with a plan that allows animated images (docs/06). */
const FORMATS: Record<string, 'png' | 'jpeg' | 'webp' | 'gif'> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export class UnsupportedAvatarError extends Error {
  constructor() {
    super(translate('image.invalid', { ns: 'people' }));
    this.name = 'UnsupportedAvatarError';
  }
}

/**
 * Uploads an image in three steps: ask for permission, upload straight to storage, and
 * confirm. The file never goes through the API.
 *
 * In the last step the server checks it really is what it claims to be.
 */
async function uploadImage<T>(route: string, file: File, confirmRoute = route): Promise<T> {
  const format = FORMATS[file.type];
  if (!format) throw new UnsupportedAvatarError();

  // The size is asked for beforehand: it's signed in the URL (docs/09, uploads).
  const upload = await api.post<AvatarUpload>(route, { format, size: file.size });

  const response = await fetch(upload.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': file.type },
    body: file,
  });
  if (!response.ok) {
    throw new Error(translate('image.uploadFailed', { ns: 'people' }));
  }

  return api.put<T>(confirmRoute, { key: upload.key });
}

export class ImageTooLargeError extends Error {
  constructor() {
    super(
      translate('image.tooBig', {
        ns: 'people',
        size: formatter().fileSize(MAX_AVATAR_BYTES),
      }),
    );
    this.name = 'ImageTooLargeError';
  }
}

/** An avatar or an icon: what's too heavy isn't even attempted (the API would reject it). */
function checkAvatar(file: File): void {
  if (file.size > MAX_AVATAR_BYTES) throw new ImageTooLargeError();
}

export function uploadAvatar(file: File): Promise<CurrentUser> {
  checkAvatar(file);
  return uploadImage<CurrentUser>('/api/v1/users/@me/avatar', file);
}

export function uploadGroupIcon(channelId: string, file: File): Promise<PrivateChannel> {
  checkAvatar(file);
  return uploadImage<PrivateChannel>(`/api/v1/channels/${channelId}/icon`, file);
}

export function uploadServerIcon(guildId: string, file: File): Promise<ServerMeta> {
  checkAvatar(file);
  return uploadImage<ServerMeta>(`/api/v1/guilds/${guildId}/icon`, file);
}

/**
 * An incoming webhook's avatar (docs/02, incoming webhooks): the same path as a group's icon,
 * with its own two routes (asking at `…/avatar/upload`, confirming at `…/avatar`).
 */
export function uploadWebhookAvatar(webhookId: string, file: File): Promise<Webhook> {
  checkAvatar(file);
  return uploadImage<Webhook>(
    `/api/v1/webhooks/${webhookId}/avatar/upload`,
    file,
    `/api/v1/webhooks/${webhookId}/avatar`,
  );
}

export class BannerTooLargeError extends Error {
  constructor() {
    super(
      translate('image.bannerTooBig', {
        ns: 'people',
        size: formatter().fileSize(MAX_BANNER_BYTES),
      }),
    );
    this.name = 'BannerTooLargeError';
  }
}

/** Before requesting anything: what's too heavy isn't even attempted (the API would reject it anyway). */
function checkBanner(file: File): void {
  if (file.size > MAX_BANNER_BYTES) throw new BannerTooLargeError();
}

export function uploadBanner(file: File): Promise<CurrentUser> {
  checkBanner(file);
  return uploadImage<CurrentUser>('/api/v1/users/@me/banner', file);
}

export function removeBanner(): Promise<CurrentUser> {
  return api.delete<CurrentUser>('/api/v1/users/@me/banner');
}

export function uploadServerBanner(guildId: string, file: File): Promise<ServerMeta> {
  checkBanner(file);
  return uploadImage<ServerMeta>(`/api/v1/guilds/${guildId}/banner`, file);
}

export function removeServerBanner(guildId: string): Promise<ServerMeta> {
  return api.delete<ServerMeta>(`/api/v1/guilds/${guildId}/banner`);
}

/**
 * An application's icon, also its bot's avatar (Klang 0.0.25; docs/09, bots): the same path as
 * a group's icon (`POST` asks, `PUT` confirms, both at `…/icon`). Never animated.
 */
export function uploadApplicationIcon(applicationId: string, file: File): Promise<Application> {
  checkAvatar(file);
  if (file.type === 'image/gif') throw new UnsupportedAvatarError();
  return uploadImage<Application>(`/api/v1/applications/${applicationId}/icon`, file);
}

/**
 * Your avatar or banner in a server (Klang 0.0.28, P3): the same path and sizes as the global
 * ones, at `/guilds/:id/members/@me/<kind>`. Returns your member entry there.
 */
export function uploadServerProfileImage(
  guildId: string,
  kind: 'avatar' | 'banner',
  file: File,
): Promise<GuildMember> {
  if (kind === 'avatar') checkAvatar(file);
  else checkBanner(file);
  return uploadImage<GuildMember>(`/api/v1/guilds/${guildId}/members/@me/${kind}`, file);
}

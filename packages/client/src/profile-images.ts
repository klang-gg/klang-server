/**
 * Uploading an image that represents something (your avatar and banner, a group's or a server's
 * icon, a webhook's or an application's avatar), shared by the web and the phone (docs/19, M1-O).
 * Three steps: ask for permission with the format and the exact size (signed in the URL, docs/09
 * uploads), upload straight to storage, and confirm. The file never goes through the API, and in
 * the last step the server checks it really is what it claims to be.
 *
 * Putting the bytes in storage is each client's (`put`): the web sends its `File`, the phone
 * streams the file from disk. So are the texts of what goes wrong.
 */
import { MAX_AVATAR_BYTES, MAX_BANNER_BYTES, type PublicUser } from '@klang/shared';

import { api } from './api.js';

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

/** The API only accepts GIF with a plan that allows animated images (docs/06). */
const FORMATS: Readonly<Record<string, ImageFormat>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** The format the API is asked for, from the file's type; null for one it doesn't take. */
export function imageFormatOf(contentType: string): ImageFormat | null {
  return FORMATS[contentType.toLowerCase()] ?? null;
}

/** The most an avatar (an icon) or a banner weighs: what's heavier isn't even attempted. */
export function maxImageBytes(kind: 'avatar' | 'banner'): number {
  return kind === 'avatar' ? MAX_AVATAR_BYTES : MAX_BANNER_BYTES;
}

interface UploadTicket {
  readonly uploadUrl: string;
  readonly key: string;
  readonly maxBytes: number;
}

/** Puts the bytes at the signed URL; throws (the client's text) if storage says no. */
export type PutImage = (uploadUrl: string) => Promise<void>;

/**
 * The three steps. Asks at `route` and confirms at `confirmRoute` (the same, except for a
 * webhook's avatar). Returns what the confirmation answers (your user, the group, the server…).
 */
export async function uploadImage<T>(
  route: string,
  image: { readonly format: ImageFormat; readonly size: number },
  put: PutImage,
  confirmRoute = route,
): Promise<T> {
  const ticket = await api.post<UploadTicket>(route, { format: image.format, size: image.size });
  await put(ticket.uploadUrl);
  return api.put<T>(confirmRoute, { key: ticket.key });
}

/** Your avatar or banner (`/users/@me/<kind>`): your user comes back with it. */
export function uploadProfileImage(
  kind: 'avatar' | 'banner',
  image: { readonly format: ImageFormat; readonly size: number },
  put: PutImage,
): Promise<PublicUser> {
  return uploadImage<PublicUser>(`/api/v1/users/@me/${kind}`, image, put);
}

/** Back to the colour strip. */
export function removeProfileBanner(): Promise<PublicUser> {
  return api.delete<PublicUser>('/api/v1/users/@me/banner');
}

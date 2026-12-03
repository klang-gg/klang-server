/**
 * Attachments on the client.
 *
 * Three steps, like the avatar: ask for permission, upload straight to storage and send the
 * message with the id. The file never goes through the API.
 */
import { ErrorCode, type Attachment } from '@klang/shared';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { ApiRequestError, api } from './api.js';
import { sellsPlans } from './instance.js';

interface UploadTicket {
  readonly id: string;
  readonly uploadUrl: string;
  readonly contentType: string;
  readonly contentDisposition: string | null;
  readonly url: string;
  readonly maxBytes: number;
}

/** An attachment already uploaded and waiting for the message to be sent. */
export interface PendingAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly width: number | null;
  readonly height: number | null;
}

/**
 * What an image or a video says to a screen reader: its alt text (`description`, which bots and
 * webhooks set since 0.0.28) or, without one, its file name.
 */
export function altTextOf(attachment: Pick<Attachment, 'filename' | 'description'>): string {
  const description = attachment.description?.trim();
  return description === undefined || description === '' ? attachment.filename : description;
}

export function isImage(attachment: Pick<Attachment, 'contentType'>): boolean {
  return attachment.contentType.startsWith('image/');
}

export function isVideo(attachment: Pick<Attachment, 'contentType'>): boolean {
  return attachment.contentType.startsWith('video/');
}

export function isAudio(attachment: Pick<Attachment, 'contentType'>): boolean {
  return attachment.contentType.startsWith('audio/');
}

/**
 * The dimensions of an image or a video, read here before uploading it: with them the
 * conversation reserves its space and doesn't jump when it finishes loading. If they can't
 * be read (odd format, broken file), it's uploaded without them.
 */
async function measure(file: File): Promise<{ width: number; height: number } | null> {
  try {
    if (file.type.startsWith('image/')) {
      const image = await createImageBitmap(file);
      const size = { width: image.width, height: image.height };
      image.close();
      return size;
    }
    if (file.type.startsWith('video/')) {
      const url = URL.createObjectURL(file);
      try {
        return await new Promise((resolve, reject) => {
          const video = document.createElement('video');
          video.preload = 'metadata';
          video.onloadedmetadata = () => {
            resolve({ width: video.videoWidth, height: video.videoHeight });
          };
          video.onerror = () => {
            reject(new Error('unreadable video'));
          };
          video.src = url;
        });
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  } catch {
    // No dimensions: it'll look the same, it just may move when loading.
  }
  return null;
}

/** What's shown under the composer if an upload doesn't go through. */
export interface AttachmentError {
  readonly text: string;
  /** It's a plan limit: the plans are offered. */
  readonly upgradable: boolean;
}

export function attachmentError(error: unknown): AttachmentError {
  if (error instanceof ApiRequestError && error.code === ErrorCode.PLAN_LIMIT_REACHED) {
    // The texts in `details` (`size`, `storage`) come in English: here the same is said in
    // the reader's language, with the limits it brings alongside.
    const details = (error.details ?? {}) as {
      maxUploadBytes?: unknown;
      maxStorageBytes?: unknown;
    };
    // In a self-hosted install (docs/14) the limit is the install's, not a plan's.
    const billing = sellsPlans();
    const text =
      typeof details.maxUploadBytes === 'number'
        ? translate(billing ? 'attachments.error.size' : 'attachments.error.sizeHere', {
            ns: 'chat',
            size: formatter().fileSize(details.maxUploadBytes),
          })
        : typeof details.maxStorageBytes === 'number'
          ? translate(billing ? 'attachments.error.storage' : 'attachments.error.storageHere', {
              ns: 'chat',
              size: formatter().fileSize(details.maxStorageBytes),
            })
          : error.message;
    return { text, upgradable: billing };
  }
  return {
    text:
      error instanceof Error
        ? error.message
        : translate('attachments.error.uploadFailed', { ns: 'chat' }),
    upgradable: false,
  };
}

export async function uploadAttachment(channelId: string, file: File): Promise<PendingAttachment> {
  const size = await measure(file);
  const ticket = await api.post<UploadTicket>(`/api/v1/channels/${channelId}/attachments`, {
    filename: file.name,
    // The type the browser declares is a hint, not a truth: the server decides which type it's
    // stored with and whether it's served inline or downloaded.
    contentType: file.type === '' ? 'application/octet-stream' : file.type,
    sizeBytes: file.size,
    ...(size !== null && size.width > 0 && size.height > 0 ? size : {}),
  });

  const headers: Record<string, string> = { 'content-type': ticket.contentType };

  // If the server signed a `content-disposition`, it's repeated as is: it's part of the
  // signature, and rebuilding it here would break it as soon as the name differed in anything.
  if (ticket.contentDisposition !== null) {
    headers['content-disposition'] = ticket.contentDisposition;
  }

  const response = await fetch(ticket.uploadUrl, { method: 'PUT', headers, body: file });
  if (!response.ok) {
    throw new Error(translate('attachments.error.uploadFailedRetry', { ns: 'chat' }));
  }

  return {
    id: ticket.id,
    filename: file.name,
    contentType: ticket.contentType,
    sizeBytes: file.size,
    url: ticket.url,
    width: size?.width ?? null,
    height: size?.height ?? null,
  };
}

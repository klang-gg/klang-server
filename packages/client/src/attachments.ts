/**
 * Attachments, without a screen (docs/02, attachments): what kind of thing each one is, the box
 * an image or a video takes before it loads, and the three steps of an upload (ask the API for a
 * signed URL, put the bytes straight in storage, send the message with the id). The file never
 * goes through the API. The web and the phone paint them each their own way and upload with
 * their own transport (`fetch` with a `File`, or the phone's request with progress), but the API
 * calls and the error rules are these.
 */
import { ErrorCode, type Attachment } from '@klang/shared';

import { ApiRequestError, api } from './api.js';
import type { PendingAttachment } from './messages.js';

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

export interface MediaBox {
  readonly width: number;
  readonly height: number;
}

/**
 * The exact box of an image or a video inside `maxWidth` × `maxHeight`, from its own dimensions:
 * reserved before it loads, so the conversation doesn't jump when it arrives. Never bigger than
 * the original. `null` without dimensions (old attachments): then it's painted as it comes.
 */
export function fitMediaBox(
  size: { readonly width: number | null; readonly height: number | null },
  maxWidth: number,
  maxHeight: number,
): MediaBox | null {
  const { width, height } = size;
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  const boxWidth = Math.round(Math.min(width, maxWidth, (maxHeight * width) / height));
  return { width: boxWidth, height: Math.round((boxWidth * height) / width) };
}

// --- Uploading ---

/** What the API answers when asked to attach a file (`POST /channels/:id/attachments`). */
export interface UploadTicket {
  readonly id: string;
  /** The signed URL the bytes go to, with `PUT`. It lasts a minute: ask right before uploading. */
  readonly uploadUrl: string;
  /** The type the server decided (the declared one is a hint): the `PUT` must say this one. */
  readonly contentType: string;
  /** Signed with the URL when the file is downloaded rather than shown: repeated as is. */
  readonly contentDisposition: string | null;
  readonly url: string;
  readonly maxBytes: number;
}

/** What the app knows of a file before uploading it. */
export interface UploadRequest {
  readonly filename: string;
  /** The type the system declares; empty if it doesn't know (it goes as `octet-stream`). */
  readonly contentType: string;
  readonly sizeBytes: number;
  /** An image's or a video's dimensions, read before uploading: they reserve its box. */
  readonly width?: number | null;
  readonly height?: number | null;
}

/** Step one: permission to attach, with the limits of the plan checked by the API. */
export function requestAttachmentUpload(
  channelId: string,
  file: UploadRequest,
): Promise<UploadTicket> {
  const { width, height } = file;
  return api.post<UploadTicket>(`/api/v1/channels/${channelId}/attachments`, {
    filename: file.filename,
    // The type the system declares is a hint, not a truth: the server decides which type it's
    // stored with and whether it's served inline or downloaded.
    contentType: file.contentType === '' ? 'application/octet-stream' : file.contentType,
    sizeBytes: file.sizeBytes,
    ...(width != null && height != null && width > 0 && height > 0 ? { width, height } : {}),
  });
}

/** Step two's headers: the ones the signature covers, exactly as the server signed them. */
export function uploadHeaders(ticket: UploadTicket): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': ticket.contentType };
  // If the server signed a `content-disposition`, it's repeated as is: it's part of the
  // signature, and rebuilding it here would break it as soon as the name differed in anything.
  if (ticket.contentDisposition !== null) {
    headers['content-disposition'] = ticket.contentDisposition;
  }
  return headers;
}

/** Step three's piece: the uploaded file, waiting for the message (`useSendMessage`). */
export function pendingAttachment(ticket: UploadTicket, file: UploadRequest): PendingAttachment {
  return {
    id: ticket.id,
    filename: file.filename,
    contentType: ticket.contentType,
    sizeBytes: file.sizeBytes,
    url: ticket.url,
    width: file.width ?? null,
    height: file.height ?? null,
  };
}

/**
 * Why an upload didn't go through, for the app to say in its language:
 * - `size` / `storage`: a plan's limit (the file, or everything you've uploaded), with the limit
 *   in bytes. `here` when the install sells no plans (docs/14): the limit is the install's.
 * - `message`: the API's own text (already in the reader's language) or the transport's.
 * - `failed`: nothing more is known.
 */
export type AttachmentProblem =
  | {
      readonly kind: 'size' | 'storage';
      readonly bytes: number;
      readonly here: boolean;
      /** A plan limit where plans are sold: a better plan would allow it. */
      readonly upgradable: boolean;
    }
  | { readonly kind: 'message'; readonly text: string; readonly upgradable: boolean }
  | { readonly kind: 'failed' };

/**
 * The web's rule (its `attachmentError`): a `PLAN_LIMIT_REACHED` says which limit with the
 * number it brings in `details` (its texts there are in English, for the logs); anything else
 * says its own message.
 */
export function attachmentProblem(error: unknown, sellsPlans: boolean): AttachmentProblem {
  if (error instanceof ApiRequestError && error.code === ErrorCode.PLAN_LIMIT_REACHED) {
    const details = (error.details ?? {}) as {
      maxUploadBytes?: unknown;
      maxStorageBytes?: unknown;
    };
    if (typeof details.maxUploadBytes === 'number') {
      return {
        kind: 'size',
        bytes: details.maxUploadBytes,
        here: !sellsPlans,
        upgradable: sellsPlans,
      };
    }
    if (typeof details.maxStorageBytes === 'number') {
      return {
        kind: 'storage',
        bytes: details.maxStorageBytes,
        here: !sellsPlans,
        upgradable: sellsPlans,
      };
    }
    return { kind: 'message', text: error.message, upgradable: sellsPlans };
  }
  if (error instanceof Error) return { kind: 'message', text: error.message, upgradable: false };
  return { kind: 'failed' };
}

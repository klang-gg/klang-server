/**
 * Attachments on the client.
 *
 * Three steps, like the avatar: ask for permission, upload straight to storage and send the
 * message with the id. The file never goes through the API. The API calls and the error rules
 * are `@klang/client/attachments`, the same ones the phone uses; here, the browser's part
 * (measuring with the DOM, `fetch` with the `File`) and the texts.
 */
import {
  attachmentProblem,
  pendingAttachment,
  requestAttachmentUpload,
  uploadHeaders,
} from '@klang/client/attachments';
import type { PendingAttachment } from '@klang/client/messages';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { sellsPlans } from './instance.js';

export { altTextOf, isAudio, isImage, isVideo } from '@klang/client/attachments';

/** An attachment already uploaded and waiting for the message to be sent (@klang/client). */
export type { PendingAttachment };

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
  // In a self-hosted install (docs/14) the limit is the install's, not a plan's.
  const problem = attachmentProblem(error, sellsPlans());
  switch (problem.kind) {
    // The texts in `details` (`size`, `storage`) come in English: here the same is said in
    // the reader's language, with the limits it brings alongside.
    case 'size':
      return {
        text: translate(problem.here ? 'attachments.error.sizeHere' : 'attachments.error.size', {
          ns: 'chat',
          size: formatter().fileSize(problem.bytes),
        }),
        upgradable: problem.upgradable,
      };
    case 'storage':
      return {
        text: translate(
          problem.here ? 'attachments.error.storageHere' : 'attachments.error.storage',
          { ns: 'chat', size: formatter().fileSize(problem.bytes) },
        ),
        upgradable: problem.upgradable,
      };
    case 'message':
      return { text: problem.text, upgradable: problem.upgradable };
    case 'failed':
      return {
        text: translate('attachments.error.uploadFailed', { ns: 'chat' }),
        upgradable: false,
      };
  }
}

export async function uploadAttachment(channelId: string, file: File): Promise<PendingAttachment> {
  const size = await measure(file);
  const request = {
    filename: file.name,
    contentType: file.type,
    sizeBytes: file.size,
    width: size?.width ?? null,
    height: size?.height ?? null,
  };
  const ticket = await requestAttachmentUpload(channelId, request);

  const response = await fetch(ticket.uploadUrl, {
    method: 'PUT',
    headers: uploadHeaders(ticket),
    body: file,
  });
  if (!response.ok) {
    throw new Error(translate('attachments.error.uploadFailedRetry', { ns: 'chat' }));
  }

  return pendingAttachment(ticket, request);
}

/**
 * Checking an image uploaded to `pending/` and moving it to its place, bound to the version
 * that was checked (docs/09, uploads).
 *
 * The presigned URL is valid for five minutes, and confirming used to be a HEAD, two GETs
 * and a copy with no condition: whoever uploaded a valid avatar, confirmed, and uploaded
 * something else to the same URL in between got the other file copied (a 5 GB "avatar",
 * an animated one without Plus, something that isn't an image served as `image/png`).
 * Now everything goes against the ETag of the first HEAD: the bytes are read with
 * `If-Match`, the copy is made with `CopySourceIfMatch`, and the copy is checked again
 * after (a HEAD of the destination with the same ETag). If the file changed at any step,
 * nothing stays and the person is asked to upload it again.
 *
 * It also reads the dimensions: an image's weight says nothing about what it takes to
 * paint it (a 256 KB palette PNG of 16000 × 16000 is ~1 GB decoded in every client that
 * shows it), so each kind has a longest side (`maxSide`).
 */
import { ErrorCode } from '@klang/shared';

import { ApiError } from './errors.js';
import {
  ANIMATION_PROBE_LENGTH,
  detectImageFormat,
  imageDimensions,
  isAnimated,
  type ImageDimensions,
  type ImageFormat,
} from './image.js';
import {
  ObjectChangedError,
  copyObject,
  deleteObject,
  headObject,
  readStoredPrefix,
  sameEtag,
} from './storage.js';

/**
 * A JPEG carries its dimensions in its first SOF segment, which can come after the
 * metadata (EXIF, ICC): if the first bytes aren't enough, up to this much more is read.
 */
const JPEG_DIMENSIONS_PROBE = 512 * 1024;

/** What was really uploaded: the version (ETag), its size and what its first bytes say. */
export interface PendingImage {
  readonly etag: string;
  readonly size: number;
  readonly format: ImageFormat | null;
  readonly dimensions: ImageDimensions | null;
  readonly animated: boolean;
}

function changed(): ApiError {
  return new ApiError(ErrorCode.INVALID_BODY, 409, {
    upload: 'The file changed while it was being checked. Upload it again.',
  });
}

/** The uploaded file, read once and bound to its version; null if there's nothing there. */
export async function readPendingImage(key: string): Promise<PendingImage | null> {
  const head = await headObject(key);
  if (!head) return null;
  try {
    const start = await readStoredPrefix(key, ANIMATION_PROBE_LENGTH, head.etag);
    const format = detectImageFormat(start);
    let dimensions = imageDimensions(start);
    if (dimensions === null && format === 'jpeg' && head.size > start.length) {
      dimensions = imageDimensions(await readStoredPrefix(key, JPEG_DIMENSIONS_PROBE, head.etag));
    }
    return {
      etag: head.etag,
      size: head.size,
      format,
      dimensions,
      animated: isAnimated(start),
    };
  } catch (error) {
    if (error instanceof ObjectChangedError) {
      await deleteObject(key).catch(() => undefined);
      throw changed();
    }
    throw error;
  }
}

/**
 * The longest side check: null if it fits, otherwise the error to throw (after deleting
 * the file). An image whose dimensions can't be read isn't accepted either.
 */
export function pixelsError(image: PendingImage, maxSide: number): ApiError | null {
  if (image.dimensions === null) {
    return new ApiError(ErrorCode.INVALID_BODY, 400, {
      format: 'That image’s size can’t be read.',
    });
  }
  const { width, height } = image.dimensions;
  if (width <= maxSide && height <= maxSide) return null;
  return new ApiError(ErrorCode.INVALID_BODY, 400, {
    dimensions: `This image can be ${String(maxSide)} × ${String(maxSide)} pixels at most.`,
    width,
    height,
    maxSide,
  });
}

/**
 * Copies the checked version to its place. If the source isn't that version anymore, or
 * the copy didn't come out with its ETag, nothing stays at `target` and it's a 409: the
 * person uploads it again.
 */
export async function promotePendingImage(
  source: string,
  target: string,
  image: PendingImage,
): Promise<void> {
  try {
    await copyObject(source, target, image.etag);
  } catch (error) {
    if (error instanceof ObjectChangedError) {
      await deleteObject(source).catch(() => undefined);
      throw changed();
    }
    throw error;
  }
  const copied = await headObject(target);
  if (!copied || !sameEtag(copied.etag, image.etag) || copied.size !== image.size) {
    await deleteObject(target).catch(() => undefined);
    await deleteObject(source).catch(() => undefined);
    throw changed();
  }
}

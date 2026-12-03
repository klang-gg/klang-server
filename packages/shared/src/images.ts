/**
 * Image type detection by **magic bytes**, not by the extension nor by the `content-type` the
 * client claims. Both are controlled by whoever uploads the file, so neither is
 * any good for deciding anything.
 *
 * Pure functions: used by the API (which decides) and the web (to warn before uploading and to
 * know whether an image moves before shrinking it, docs/02, server stickers). They used
 * to live in `apps/api/src/image.ts`, which now only re-exports them.
 */
export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const GIF_SIGNATURE = [0x47, 0x49, 0x46, 0x38];
const RIFF_SIGNATURE = [0x52, 0x49, 0x46, 0x46];
const WEBP_SIGNATURE = [0x57, 0x45, 0x42, 0x50];

/** Bytes that must be read to be able to decide. WebP needs up to the 12th. */
export const IMAGE_SIGNATURE_LENGTH = 12;

const CONTENT_TYPES: Record<ImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const EXTENSIONS: Record<ImageFormat, string> = {
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
  gif: 'gif',
};

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

export function detectImageFormat(bytes: Uint8Array): ImageFormat | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'png';
  if (startsWith(bytes, JPEG_SIGNATURE)) return 'jpeg';
  if (startsWith(bytes, GIF_SIGNATURE)) return 'gif';
  if (startsWith(bytes, RIFF_SIGNATURE) && startsWith(bytes, WEBP_SIGNATURE, 8)) return 'webp';
  return null;
}

export function contentTypeOf(format: ImageFormat): string {
  return CONTENT_TYPES[format];
}

export function extensionOf(format: ImageFormat): string {
  return EXTENSIONS[format];
}

/** How many bytes from the start are needed to know whether an image moves. */
export const ANIMATION_PROBE_LENGTH = 4096;

/**
 * Whether an image is animated, looking only at its start (docs/06: animated avatars and icons
 * are paid). A GIF is always taken as animated; for a WebP the animation bit of its VP8X header
 * says it; an animated PNG (APNG) carries an `acTL` chunk before the first `IDAT`.
 */
export function isAnimated(bytes: Uint8Array): boolean {
  const format = detectImageFormat(bytes);
  if (format === 'gif') return true;
  if (format === 'webp') {
    const vp8x = [0x56, 0x50, 0x38, 0x58];
    return startsWith(bytes, vp8x, 12) && ((bytes[20] ?? 0) & 0x02) !== 0;
  }
  if (format === 'png') {
    // Chunks: length (4), type (4), data, CRC (4). They're walked until the first IDAT.
    let i = 8;
    while (i + 8 <= bytes.length) {
      const length =
        ((bytes[i] ?? 0) << 24) |
        ((bytes[i + 1] ?? 0) << 16) |
        ((bytes[i + 2] ?? 0) << 8) |
        (bytes[i + 3] ?? 0);
      const type = String.fromCharCode(...bytes.slice(i + 4, i + 8));
      if (type === 'acTL') return true;
      if (type === 'IDAT') return false;
      i += 12 + length;
    }
  }
  return false;
}

/** Width and height of an image. */
export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * An image's dimensions, reading only its header: they're used to reserve its space in the
 * conversation before it loads (the preview of a link to an image). PNG, GIF and WebP carry
 * them at the start; a JPEG, in its first SOF segment, which may come after the metadata
 * (EXIF): that's why its segments are walked.
 */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  const u16be = (i: number): number => ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
  const u16le = (i: number): number => (bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8);
  const u24le = (i: number): number => u16le(i) | ((bytes[i + 2] ?? 0) << 16);
  const u32be = (i: number): number => ((u16be(i) << 16) | u16be(i + 2)) >>> 0;
  const valid = (width: number, height: number): ImageDimensions | null =>
    width > 0 && height > 0 && width <= 50_000 && height <= 50_000 ? { width, height } : null;

  switch (detectImageFormat(bytes)) {
    case 'png':
      // The signature (8) and the IHDR chunk: length (4), type (4), width (4) and height (4).
      return bytes.length >= 24 ? valid(u32be(16), u32be(20)) : null;
    case 'gif':
      return bytes.length >= 10 ? valid(u16le(6), u16le(8)) : null;
    case 'webp': {
      const type = String.fromCharCode(...bytes.slice(12, 16));
      if (type === 'VP8X' && bytes.length >= 30) return valid(u24le(24) + 1, u24le(27) + 1);
      if (type === 'VP8L' && bytes.length >= 25) {
        const b = (i: number): number => bytes[21 + i] ?? 0;
        const width = 1 + (((b(1) & 0x3f) << 8) | b(0));
        const height = 1 + (((b(3) & 0x0f) << 10) | (b(2) << 2) | ((b(1) & 0xc0) >> 6));
        return valid(width, height);
      }
      if (type === 'VP8 ' && bytes.length >= 30) {
        return valid(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
      }
      return null;
    }
    case 'jpeg': {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) return null;
        const marker = bytes[i + 1] ?? 0;
        // Padding between segments.
        if (marker === 0xff) {
          i++;
          continue;
        }
        // SOF0…SOF15, except DHT (C4), JPG (C8) and DAC (CC): that's where the dimensions are.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return valid(u16be(i + 7), u16be(i + 5));
        }
        // No length: the start of the image or a restart.
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        i += 2 + u16be(i + 2);
      }
      return null;
    }
    default:
      return null;
  }
}

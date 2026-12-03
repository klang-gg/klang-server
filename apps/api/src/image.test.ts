import { describe, expect, it } from 'vitest';

import { detectImageFormat, isAnimated, imageDimensions } from './image.js';

/**
 * Magic-byte detection is the only thing that separates an avatar from an arbitrary file
 * served from the attachments domain, so it is worth having it covered.
 */
function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0);
const GIF = bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0);
const WEBP = bytes(0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50);

describe('detectImageFormat', () => {
  it('recognises the formats by their signature', () => {
    expect(detectImageFormat(PNG)).toBe('png');
    expect(detectImageFormat(JPEG)).toBe('jpeg');
    expect(detectImageFormat(GIF)).toBe('gif');
    expect(detectImageFormat(WEBP)).toBe('webp');
  });

  it('rejects an HTML even if it comes with an image name', () => {
    const html = new TextEncoder().encode('<html><script>alert(1)</script>');
    expect(detectImageFormat(html)).toBeNull();
  });

  it('rejects a RIFF that is not WebP', () => {
    // A WAV starts just like a WebP: they only differ at byte 8.
    const wav = bytes(0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x41, 0x56, 0x45);
    expect(detectImageFormat(wav)).toBeNull();
  });

  it('does not trust a truncated signature', () => {
    expect(detectImageFormat(bytes(0x89, 0x50))).toBeNull();
    expect(detectImageFormat(bytes())).toBeNull();
  });
});

describe('isAnimated', () => {
  const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
  const chunk = (type: string, data: number[] = []) => [
    0,
    0,
    0,
    data.length,
    ...ascii(type),
    ...data,
    0,
    0,
    0,
    0,
  ];
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  it('a GIF always counts as animated', () => {
    expect(isAnimated(bytes(...ascii('GIF89a'), 0, 0))).toBe(true);
  });

  it('a WebP is animated if its VP8X header says so', () => {
    const webp = (flags: number) =>
      bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, flags);
    expect(isAnimated(webp(0x02))).toBe(true);
    expect(isAnimated(webp(0x10))).toBe(false);
    expect(
      isAnimated(bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8 '))),
    ).toBe(false);
  });

  it('a PNG is animated if it has acTL before the data (APNG)', () => {
    const ihdr = chunk('IHDR', new Array<number>(13).fill(0));
    expect(
      isAnimated(
        bytes(...png, ...ihdr, ...chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]), ...chunk('IDAT')),
      ),
    ).toBe(true);
    expect(isAnimated(bytes(...png, ...ihdr, ...chunk('IDAT'), ...chunk('acTL')))).toBe(false);
  });

  it('a JPEG never is', () => {
    expect(isAnimated(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe(false);
  });
});

describe('imageDimensions', () => {
  it('reads the dimensions of a PNG from its IHDR', () => {
    const png = bytes(
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
      0,
      0,
      0x04,
      0xb0,
      0,
      0,
      0x02,
      0x76,
    );
    expect(imageDimensions(png)).toEqual({ width: 1200, height: 630 });
  });

  it('reads the dimensions of a GIF', () => {
    expect(
      imageDimensions(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0xe0, 0x01, 0x0e, 0x01)),
    ).toEqual({
      width: 480,
      height: 270,
    });
  });

  it('finds the SOF of a JPEG by skipping its segments (EXIF included)', () => {
    const jpeg = bytes(
      0xff,
      0xd8,
      // APP1 (EXIF) 8 bytes long: skipped.
      0xff,
      0xe1,
      0x00,
      0x08,
      1,
      2,
      3,
      4,
      5,
      6,
      // SOF0: length, precision, height (360) and width (480).
      0xff,
      0xc0,
      0x00,
      0x11,
      0x08,
      0x01,
      0x68,
      0x01,
      0xe0,
      0x03,
    );
    expect(imageDimensions(jpeg)).toEqual({ width: 480, height: 360 });
  });

  it('reads the dimensions of a VP8X WebP', () => {
    const webp = bytes(
      0x52,
      0x49,
      0x46,
      0x46,
      0,
      0,
      0,
      0,
      0x57,
      0x45,
      0x42,
      0x50,
      0x56,
      0x50,
      0x38,
      0x58,
      10,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      // width - 1 and height - 1 in 24 bits.
      0x7f,
      0x02,
      0x00,
      0x67,
      0x01,
      0x00,
    );
    expect(imageDimensions(webp)).toEqual({ width: 640, height: 360 });
  });

  it('without a whole header, or if it is not an image, null', () => {
    expect(imageDimensions(PNG)).toBeNull();
    expect(imageDimensions(new TextEncoder().encode('<html>'))).toBeNull();
  });
});

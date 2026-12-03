import { describe, expect, it } from 'vitest';

import { sniffContentType, storedFileHeaders } from './attachments.js';

/**
 * The type of a file the API uploads itself (a bot's or a webhook's, 0.0.27, U7): by its first
 * bytes, never by its name or what the client says.
 */
function bytes(...parts: (string | number[])[]): Uint8Array {
  return Buffer.concat(
    parts.map((part) =>
      typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part),
    ),
  );
}

describe('sniffContentType', () => {
  it('the previewable ones, by their magic bytes', () => {
    expect(sniffContentType(bytes([0x89], 'PNG\r\n\x1a\n'))).toBe('image/png');
    expect(sniffContentType(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffContentType(bytes('GIF89a'))).toBe('image/gif');
    expect(sniffContentType(bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))).toBe('image/webp');
    expect(sniffContentType(bytes('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffContentType(bytes([0, 0, 0, 0x20], 'ftypisom'))).toBe('video/mp4');
    expect(sniffContentType(bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], 'webm'))).toBe(
      'video/webm',
    );
    expect(sniffContentType(bytes('OggS'))).toBe('audio/ogg');
    expect(sniffContentType(bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '))).toBe('audio/wav');
    expect(sniffContentType(bytes('ID3', [4, 0]))).toBe('audio/mpeg');
    expect(sniffContentType(bytes([0xff, 0xfb, 0x90]))).toBe('audio/mpeg');
  });

  it('anything else is nothing: a download', () => {
    expect(sniffContentType(bytes('MZ', [0x90, 0x00]))).toBeNull();
    expect(sniffContentType(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
    expect(sniffContentType(bytes('<!doctype html><script>'))).toBeNull();
    // QuickTime and an audio-only M4A aren't the video a browser plays inline.
    expect(sniffContentType(bytes([0, 0, 0, 0x14], 'ftypqt  '))).toBeNull();
    // Matroska that isn't WebM.
    expect(sniffContentType(bytes([0x1a, 0x45, 0xdf, 0xa3], 'matroska'))).toBeNull();
    expect(sniffContentType(new Uint8Array())).toBeNull();
  });
});

describe('storedFileHeaders', () => {
  it('an image: its own type, inline, with its size', () => {
    const png = Buffer.alloc(40);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(storedFileHeaders(png, 'cat.png')).toEqual({
      contentType: 'image/png',
      contentDisposition: undefined,
      width: 640,
      height: 480,
    });
  });

  it('a “.png” that is an executable: a download, with its name and no quotes that break it', () => {
    expect(storedFileHeaders(bytes('MZ'), 'cat".png')).toEqual({
      contentType: 'application/octet-stream',
      contentDisposition: 'attachment; filename="cat_.png"',
      width: null,
      height: null,
    });
  });
});

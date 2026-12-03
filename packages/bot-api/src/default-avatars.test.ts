import { describe, expect, it } from 'vitest';

import { DEFAULT_AVATAR_COUNT } from './cdn.js';
import {
  crc32,
  DEFAULT_AVATAR_COLORS,
  DEFAULT_AVATAR_SIDE,
  defaultAvatarPng,
} from './default-avatars.js';

/** zlib, back (the runtime's own `DecompressionStream`). */
async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface Chunk {
  readonly type: string;
  readonly data: Uint8Array;
}

/** A PNG's chunks, checking each one's CRC. */
function chunksOf(png: Uint8Array): Chunk[] {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Chunk[] = [];
  let at = 8;
  while (at < png.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    expect(view.getUint32(at + 8 + length), type).toBe(
      crc32(png.subarray(at + 4, at + 8 + length)),
    );
    out.push({ type, data });
    at += 12 + length;
  }
  return out;
}

describe('the default avatars', () => {
  it('one per index a library asks for (0-5), as many as colours', () => {
    expect(DEFAULT_AVATAR_COLORS).toHaveLength(DEFAULT_AVATAR_COUNT);
  });

  it('CRC-32 as PNG wants it', () => {
    expect(crc32(new TextEncoder().encode('IEND'))).toBe(0xae426082);
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('a valid 256 × 256 RGB PNG of its colour, the same bytes every time', async () => {
    for (let index = 0; index < DEFAULT_AVATAR_COUNT; index++) {
      const png = await defaultAvatarPng(index);
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const chunks = chunksOf(png);
      expect(chunks.map((chunk) => chunk.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
      const header = new DataView(
        chunks[0]?.data.buffer ?? new ArrayBuffer(0),
        chunks[0]?.data.byteOffset,
      );
      expect(header.getUint32(0)).toBe(DEFAULT_AVATAR_SIDE);
      expect(header.getUint32(4)).toBe(DEFAULT_AVATAR_SIDE);
      expect([...(chunks[0]?.data.subarray(8) ?? [])]).toEqual([8, 2, 0, 0, 0]);
      const raw = await inflate(chunks[1]?.data ?? new Uint8Array(0));
      const row = 1 + DEFAULT_AVATAR_SIDE * 3;
      expect(raw.length).toBe(row * DEFAULT_AVATAR_SIDE);
      const color = DEFAULT_AVATAR_COLORS[index] ?? -1;
      const rgb = [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
      for (const y of [0, 128, 255]) {
        expect(raw[y * row]).toBe(0);
        expect([...raw.subarray(y * row + 1, y * row + 4)]).toEqual(rgb);
        expect([...raw.subarray(y * row + row - 3, y * row + row)]).toEqual(rgb);
      }
      // Small: a flat colour compresses to almost nothing.
      expect(png.length).toBeLessThan(2048);
      expect(await defaultAvatarPng(index)).toBe(png);
    }
  });
});

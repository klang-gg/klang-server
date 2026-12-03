/**
 * The default avatars (`embed/avatars/{0-5}.png`): what a library shows for someone without an
 * avatar (discord.js's `displayAvatarURL()`, discord.py's `display_avatar`). Klang stores none: the
 * app paints the initial on the person's colour (packages/ui, `avatar.tsx`), and the path has no
 * name. So each one is a flat square in one of those colours, made here once per isolate and
 * never stored: `oklch(0.6 0.15 h)` with the first six hues of the app's palette, in sRGB.
 */

/** 0-5, as `embed/avatars/{n}.png`. */
export const DEFAULT_AVATAR_COLORS: readonly number[] = [
  0x3a81d7, 0x7970d5, 0xa161bd, 0xc0558d, 0xca545a, 0x25984d,
];

/** Discord's are 256 × 256; clients crop them round. */
export const DEFAULT_AVATAR_SIDE = 256;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A PNG chunk: length, type, data and the CRC of type and data. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** zlib (what PNG's IDAT holds), with the runtime's own `CompressionStream`. */
async function zlib(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A square PNG of one colour (8-bit RGB, no filter). */
export async function solidPng(side: number, rgb: number): Promise<Uint8Array> {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, side);
  view.setUint32(4, side);
  header.set([8, 2, 0, 0, 0], 8); // depth 8, RGB, deflate, no filter method, no interlace
  const row = 1 + side * 3;
  const raw = new Uint8Array(row * side);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const at = y * row + 1 + x * 3;
      raw[at] = (rgb >> 16) & 0xff;
      raw[at + 1] = (rgb >> 8) & 0xff;
      raw[at + 2] = rgb & 0xff;
    }
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', await zlib(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const made = new Map<number, Promise<Uint8Array>>();

/** The n-th default avatar's PNG (0-5), made the first time it's asked for. */
export function defaultAvatarPng(index: number): Promise<Uint8Array> {
  let png = made.get(index);
  if (png === undefined) {
    png = solidPng(DEFAULT_AVATAR_SIDE, DEFAULT_AVATAR_COLORS[index] ?? 0x3a81d7);
    made.set(index, png);
  }
  return png;
}

import { describe, expect, it } from 'vitest';

import { createMessageSchema } from './message.js';
import {
  STICKER_MAX_SIDE,
  STICKER_MAX_BYTES,
  searchStickers,
  fitsAsSticker,
  stickerKey,
  createStickerSchema,
  createStickerUploadSchema,
  updateStickerSchema,
  stickerFitSize,
  stickerUrl,
} from './stickers.js';

describe('createStickerSchema', () => {
  const base = { name: 'Gato feliz', emoji: '😺', key: 'pendientes/stickers/1/2.png' };

  it('accepts a name in any language, with spaces, and trims the ends', () => {
    expect(createStickerSchema.parse({ ...base, name: '  ¡Ñandú contento!  ' }).name).toBe(
      '¡Ñandú contento!',
    );
    expect(createStickerSchema.parse({ ...base, name: 'ねこ' }).name).toBe('ねこ');
  });

  it('the name is 2 to 30, without control characters', () => {
    for (const name of ['a', ' a ', 'x'.repeat(31), 'con\nsalto', 'tab\tdentro']) {
      expect(createStickerSchema.safeParse({ ...base, name }).success, name).toBe(false);
    }
    expect(createStickerSchema.safeParse({ ...base, name: 'x'.repeat(30) }).success).toBe(true);
  });

  it('the emoji is a single Unicode one (with tone or sequence)', () => {
    for (const emoji of ['👍🏽', '👨‍👩‍👧', '🇪🇸', '❤️']) {
      expect(createStickerSchema.safeParse({ ...base, emoji }).success, emoji).toBe(true);
    }
    for (const emoji of ['', 'a', '😀😀', 'gato:123', '<:gato:123>', ':)']) {
      expect(createStickerSchema.safeParse({ ...base, emoji }).success, emoji).toBe(false);
    }
  });

  it('the description is optional, up to 100, and empty means none', () => {
    expect(createStickerSchema.parse(base).description).toBeUndefined();
    expect(createStickerSchema.parse({ ...base, description: '   ' }).description).toBeNull();
    expect(createStickerSchema.parse({ ...base, description: ' Un gato ' }).description).toBe(
      'Un gato',
    );
    expect(createStickerSchema.safeParse({ ...base, description: 'x'.repeat(101) }).success).toBe(
      false,
    );
  });
});

describe('updateStickerSchema', () => {
  it('requires changing something, and null or empty remove the description', () => {
    expect(updateStickerSchema.safeParse({}).success).toBe(false);
    expect(updateStickerSchema.parse({ description: null }).description).toBeNull();
    expect(updateStickerSchema.parse({ description: '' }).description).toBeNull();
    expect(updateStickerSchema.parse({ emoji: '🔥' }).emoji).toBe('🔥');
  });
});

describe('createStickerUploadSchema', () => {
  it('PNG, WebP or GIF up to 512 KB; neither JPEG nor bigger', () => {
    expect(createStickerUploadSchema.safeParse({ format: 'png', size: 1 }).success).toBe(true);
    expect(
      createStickerUploadSchema.safeParse({ format: 'gif', size: STICKER_MAX_BYTES }).success,
    ).toBe(true);
    expect(
      createStickerUploadSchema.safeParse({ format: 'webp', size: STICKER_MAX_BYTES + 1 }).success,
    ).toBe(false);
    expect(createStickerUploadSchema.safeParse({ format: 'jpeg', size: 10 }).success).toBe(false);
  });
});

describe('the dimensions', () => {
  it('fits up to 320 × 320', () => {
    expect(fitsAsSticker({ width: 320, height: 320 })).toBe(true);
    expect(fitsAsSticker({ width: 320, height: 100 })).toBe(true);
    expect(fitsAsSticker({ width: 321, height: 10 })).toBe(false);
    expect(fitsAsSticker({ width: 0, height: 10 })).toBe(false);
  });

  it('shrinking leaves the long side at 320 without distorting, and does not enlarge', () => {
    expect(stickerFitSize({ width: 640, height: 320 })).toEqual({ width: 320, height: 160 });
    expect(stickerFitSize({ width: 500, height: 1000 })).toEqual({ width: 160, height: 320 });
    expect(stickerFitSize({ width: 100, height: 80 })).toEqual({ width: 100, height: 80 });
    const thin = stickerFitSize({ width: 10_000, height: 3 });
    expect(thin.width).toBe(STICKER_MAX_SIDE);
    expect(thin.height).toBe(1);
  });
});

describe('where it lives', () => {
  it('stickers/<id>, without server or extension', () => {
    expect(stickerKey(12n)).toBe('stickers/12');
    expect(stickerUrl('https://cdn.klang.gg/', '12')).toBe('https://cdn.klang.gg/stickers/12');
  });
});

describe('searchStickers', () => {
  const stickers = [
    { name: 'Gato feliz', emoji: '😺' },
    { name: 'Perro', emoji: '🐶' },
    { name: 'Súper gato', emoji: '😂' },
    { name: 'Risa', emoji: '😂' },
  ];

  it('without a search, all', () => {
    expect(searchStickers(stickers, '  ')).toHaveLength(4);
  });

  it('by emoji, exact, and by name: first the ones that start like that', () => {
    expect(searchStickers(stickers, '😂').map((s) => s.name)).toEqual(['Súper gato', 'Risa']);
    expect(searchStickers(stickers, 'gato').map((s) => s.name)).toEqual([
      'Gato feliz',
      'Súper gato',
    ]);
    expect(searchStickers(stickers, 'super').map((s) => s.name)).toEqual(['Súper gato']);
    expect(searchStickers(stickers, 'nada')).toEqual([]);
  });
});

describe('createMessageSchema', () => {
  it('a message carries a sticker by its id', () => {
    expect(createMessageSchema.parse({ content: '', stickerId: '123' }).stickerId).toBe('123');
    expect(createMessageSchema.safeParse({ content: '', stickerId: 'gato' }).success).toBe(false);
  });
});

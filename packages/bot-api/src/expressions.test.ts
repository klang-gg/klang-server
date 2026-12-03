import { describe, expect, it } from 'vitest';

import {
  createEmojiBodySchema,
  imageDataSchema,
  modifyEmojiBodySchema,
  modifyStickerBodySchema,
  toApiGuildEmoji,
  toApiGuildSticker,
} from './expressions.js';
import { compatId } from './ids.js';
import { ana, GUILD_ID } from './testing/fixtures.js';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('image data', () => {
  it('a data URI of an image → its base64; anything else, or too big, a problem', () => {
    const schema = imageDataSchema(1024);
    expect(schema.parse(`data:image/png;base64,${PNG_BASE64}`)).toBe(PNG_BASE64);
    expect(schema.safeParse(`data:image/webp;base64,${PNG_BASE64}`).success).toBe(true);
    expect(schema.safeParse('https://example.com/a.png').success).toBe(false);
    expect(schema.safeParse(`data:text/html;base64,${PNG_BASE64}`).success).toBe(false);
    expect(schema.safeParse('data:image/png;base64,***').success).toBe(false);
    // 2000 base64 characters are 1500 bytes: over 1 KB, refused before decoding.
    expect(schema.safeParse(`data:image/png;base64,${'A'.repeat(2000)}`).success).toBe(false);
    expect(schema.safeParse(`data:image/png;base64,${'A'.repeat(1364)}`).success).toBe(true);
  });
});

describe('emoji bodies', () => {
  it('Discord’s name rules; roles only empty, since Klang’s emojis are for everyone', () => {
    const create = createEmojiBodySchema(256 * 1024);
    const image = `data:image/png;base64,${PNG_BASE64}`;
    expect(create.parse({ name: 'party_time', image, roles: [] })).toMatchObject({
      name: 'party_time',
      image: PNG_BASE64,
    });
    expect(create.safeParse({ name: 'x', image }).success).toBe(false);
    expect(create.safeParse({ name: 'with space', image }).success).toBe(false);
    const roled = create.safeParse({ name: 'party', image, roles: ['1'] });
    expect(roled.success).toBe(false);
    expect(roled.error?.issues[0]?.path).toEqual(['roles']);
    expect(modifyEmojiBodySchema.parse({ name: 'renamed', roles: null })).toEqual({
      name: 'renamed',
      roles: null,
    });
    expect(modifyEmojiBodySchema.parse({})).toEqual({});
  });
});

describe('sticker bodies', () => {
  it('tags that are one emoji are its emoji, anything else is left; an empty description removes it', () => {
    expect(modifyStickerBodySchema.parse({ name: 'Wave', description: '', tags: '👋' })).toEqual({
      name: 'Wave',
      description: null,
      emoji: '👋',
    });
    expect(modifyStickerBodySchema.parse({})).toEqual({});
    // Not one emoji (discord.py sends its Unicode name): accepted, and the emoji stays.
    expect(modifyStickerBodySchema.parse({ tags: 'WAVING_HAND_SIGN' })).toEqual({});
    expect(modifyStickerBodySchema.parse({ tags: '👋👋' })).toEqual({});
    expect(modifyStickerBodySchema.safeParse({ name: 'x' }).success).toBe(false);
  });
});

describe('emojis and stickers out', () => {
  const emoji = {
    id: '1500',
    guildId: GUILD_ID,
    name: 'party',
    animated: true,
    user: ana,
    createdAt: '2026-11-26T00:00:00.000Z',
  };

  it('the uploader only to whoever manages them', () => {
    expect(toApiGuildEmoji(emoji, true)).toMatchObject({
      id: compatId('1500'),
      name: 'party',
      animated: true,
      roles: [],
      user: { id: compatId(ana.id) },
    });
    expect(toApiGuildEmoji(emoji, false)).not.toHaveProperty('user');
    expect(toApiGuildEmoji({ ...emoji, user: null }, true)).not.toHaveProperty('user');
  });

  it('a sticker with its description, its emoji as tags, a guild sticker of its server', () => {
    const sticker = {
      id: '1600',
      guildId: GUILD_ID,
      name: 'Wave',
      emoji: '👋',
      animated: false,
      description: 'A hand',
      user: ana,
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    expect(toApiGuildSticker(sticker, true)).toEqual({
      id: compatId('1600'),
      name: 'Wave',
      description: 'A hand',
      tags: '👋',
      type: 2,
      format_type: 1,
      available: true,
      guild_id: compatId(GUILD_ID),
      user: expect.objectContaining({ id: compatId(ana.id) }) as unknown,
    });
    expect(toApiGuildSticker(sticker, false)).not.toHaveProperty('user');
  });
});

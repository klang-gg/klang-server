import { describe, expect, it } from 'vitest';

import { reactionEmojiSchema } from './message.js';

describe('reactionEmojiSchema', () => {
  it('accepts an emoji, with its tone, sequence, flag or keycap', () => {
    for (const emoji of ['👍', '❤️', '👍🏽', '👩‍👩‍👧', '🏳️‍🌈', '🇪🇸', '1️⃣', '😂']) {
      expect(reactionEmojiSchema.safeParse(emoji).success, emoji).toBe(true);
    }
  });

  it('rejects text, several emojis or an emoji with text', () => {
    for (const text of ['', 'a', 'hola', '👍👍', '👍 ', 'ok👍', '<b>', '1']) {
      expect(reactionEmojiSchema.safeParse(text).success, text).toBe(false);
    }
  });
});

describe('reactionEmojiSchema with server emojis', () => {
  it('accepts a custom one as name:id or a:name:id', () => {
    for (const emoji of ['gato:123', 'a:gato_baila:9876543210987654321', 'Ok_2:1']) {
      expect(reactionEmojiSchema.safeParse(emoji).success, emoji).toBe(true);
    }
  });

  it('rejects the message form, invalid names and non-numeric ids', () => {
    for (const text of ['<:gato:123>', 'g:123', 'gato:', ':123', 'gato:abc', 'b:gato:1', 'ñu:1']) {
      expect(reactionEmojiSchema.safeParse(text).success, text).toBe(false);
    }
  });
});

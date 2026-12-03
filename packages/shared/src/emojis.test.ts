import { describe, expect, it } from 'vitest';

import {
  EMOJI_NAME_PATTERN,
  emojiKey,
  createEmojiUploadSchema,
  emojisAsText,
  emojiWireForm,
  parseReactionEmoji,
  parseCustomEmojis,
  replaceCustomEmojis,
  isOnlyEmojis,
  reactionText,
  tokenizeCustomEmojis,
  type ReactionEmoji,
  emojiUrl,
} from './emojis.js';
import { markdown, type MarkdownBlock } from './markdown.js';

describe('emoji names', () => {
  it('unaccented letters, digits and _, 2 to 32', () => {
    for (const name of ['ok', 'gato_baila', 'A1', 'x'.repeat(32), '__']) {
      expect(EMOJI_NAME_PATTERN.test(name), name).toBe(true);
    }
    for (const name of ['a', 'x'.repeat(33), 'gato baila', 'ñu', 'gato-baila', ':ok:', '']) {
      expect(EMOJI_NAME_PATTERN.test(name), name).toBe(false);
    }
  });

  it('the upload requires an image format and 256 KB at most', () => {
    expect(createEmojiUploadSchema.safeParse({ format: 'gif', size: 1000 }).success).toBe(true);
    expect(createEmojiUploadSchema.safeParse({ format: 'gif', size: 256 * 1024 }).success).toBe(
      true,
    );
    expect(createEmojiUploadSchema.safeParse({ format: 'png', size: 256 * 1024 + 1 }).success).toBe(
      false,
    );
    expect(createEmojiUploadSchema.safeParse({ format: 'svg', size: 10 }).success).toBe(false);
  });
});

describe('tokenizeCustomEmojis', () => {
  it('splits the text by <:name:id> and <a:name:id>', () => {
    expect(tokenizeCustomEmojis('hola <:gato:12> y <a:baila:34>!')).toEqual([
      { type: 'text', text: 'hola ' },
      { type: 'emoji', id: '12', name: 'gato', animated: false },
      { type: 'text', text: ' y ' },
      { type: 'emoji', id: '34', name: 'baila', animated: true },
      { type: 'text', text: '!' },
    ]);
  });

  it('what does not have the exact shape stays as text', () => {
    for (const text of ['<:g:12>', '<:gato:>', '<b:gato:1>', '<:gato:12', ':gato:', '<@12>']) {
      expect(tokenizeCustomEmojis(text), text).toEqual([{ type: 'text', text }]);
    }
  });

  it('a text without emojis is a single piece', () => {
    expect(tokenizeCustomEmojis('nada')).toEqual([{ type: 'text', text: 'nada' }]);
    expect(tokenizeCustomEmojis('')).toEqual([]);
  });
});

describe('parseCustomEmojis and replacing', () => {
  it('finds the ones outside code, without repeats', () => {
    expect(
      parseCustomEmojis('<:a1:1> <:a1:1> `<:b2:2>` ```\n<:c3:3>\n``` <a:d4:4>').map((e) => e.id),
    ).toEqual(['1', '4']);
  });

  it('replaces each emoji with what is decided and leaves code as it was', () => {
    const text = 'ey <:gato:1> `<:gato:1>` <a:nope:2>';
    const result = replaceCustomEmojis(text, (emoji) =>
      emoji.id === '1' ? emojiWireForm({ ...emoji, name: 'Gato' }) : `:${emoji.name}:`,
    );
    expect(result).toBe('ey <:Gato:1> `<:gato:1>` :nope:');
  });

  it('emojisComoTexto leaves them as :name: for a notice line', () => {
    expect(emojisAsText('hola <a:baila:3> <:ok:4>')).toBe('hola :baila: :ok:');
  });
});

describe('Markdown does not break an emoji', () => {
  it('the name _ are neither italics nor underline', () => {
    const [block] = markdown('mira <:__raro__:5> y <:_x_:6>');
    expect(block).toEqual({
      type: 'paragraph',
      children: [{ type: 'text', text: 'mira <:__raro__:5> y <:_x_:6>' }],
    } satisfies MarkdownBlock);
  });
});

describe('soloEmojis (en grande)', () => {
  it('only custom emojis, Unicode or both, with spaces', () => {
    for (const text of ['<:gato:1>', ' <a:x1:2> <:y2:3> ', '😂', '👍🏽 <:gato:1>', '🇪🇸🇪🇸', '1️⃣ 😂']) {
      expect(isOnlyEmojis(text), text).toBe(true);
    }
  });

  it('with text, code, nothing or too many, no', () => {
    const tooMany = '<:gato:1>'.repeat(28);
    for (const text of ['hola <:gato:1>', '`<:gato:1>`', '', '   ', tooMany, '1']) {
      expect(isOnlyEmojis(text), text).toBe(false);
    }
    expect(isOnlyEmojis('<:gato:1>'.repeat(27))).toBe(true);
  });
});

describe('reactions', () => {
  it('reads a Unicode or a custom emoji', () => {
    expect(parseReactionEmoji('👍')).toEqual({
      kind: 'unicode',
      emoji: '👍',
    } satisfies ReactionEmoji);
    expect(parseReactionEmoji('gato:12')).toEqual({
      kind: 'custom',
      id: '12',
      name: 'gato',
      animated: false,
    } satisfies ReactionEmoji);
    expect(parseReactionEmoji('a:baila:34')).toEqual({
      kind: 'custom',
      id: '34',
      name: 'baila',
      animated: true,
    } satisfies ReactionEmoji);
    expect(parseReactionEmoji('hola')).toBeNull();
  });

  it('textoDeReaccion is the opposite', () => {
    expect(reactionText({ id: '34', name: 'baila', animated: true })).toBe('a:baila:34');
    expect(reactionText({ id: '12', name: 'gato', animated: false })).toBe('gato:12');
  });
});

describe('where the image lives', () => {
  it('only with the id: enough to paint it without knowing its server', () => {
    expect(emojiKey(12n)).toBe('emojis/12');
    expect(emojiUrl('https://cdn.klangcdn.com/', '12')).toBe('https://cdn.klangcdn.com/emojis/12');
  });
});

import { describe, expect, it } from 'vitest';

import {
  HIDDEN_SPOILER,
  markdown,
  inlineMarkdown,
  stripMarkdown,
  type MarkdownBlock,
  type InlineNode,
} from './markdown.js';

const t = (text: string): InlineNode => ({ type: 'text', text });

describe('inlineMarkdown', () => {
  it('bold, italics, underline, strikethrough, spoiler and code', () => {
    expect(inlineMarkdown('**a** *b* __c__ ~~d~~ ||e|| `f`')).toEqual([
      { type: 'bold', children: [t('a')] },
      t(' '),
      { type: 'italic', children: [t('b')] },
      t(' '),
      { type: 'underline', children: [t('c')] },
      t(' '),
      { type: 'strikethrough', children: [t('d')] },
      t(' '),
      { type: 'spoiler', children: [t('e')] },
      t(' '),
      { type: 'code', text: 'f' },
    ] satisfies InlineNode[]);
  });

  it('nested: bold with italics inside', () => {
    expect(inlineMarkdown('**hola *mundo***')).toEqual([
      { type: 'bold', children: [t('hola '), { type: 'italic', children: [t('mundo')] }] },
    ] satisfies InlineNode[]);
    expect(inlineMarkdown('***las dos***')).toEqual([
      { type: 'bold', children: [{ type: 'italic', children: [t('las dos')] }] },
    ] satisfies InlineNode[]);
    expect(inlineMarkdown('**hola _mundo_**')).toEqual([
      { type: 'bold', children: [t('hola '), { type: 'italic', children: [t('mundo')] }] },
    ] satisfies InlineNode[]);
  });

  it('what does not close keeps its marks', () => {
    expect(inlineMarkdown('**hola')).toEqual([t('**hola')]);
    expect(inlineMarkdown('2 * 3 = 6')).toEqual([t('2 * 3 = 6')]);
    expect(inlineMarkdown('`sin cerrar')).toEqual([t('`sin cerrar')]);
  });

  it('snake_case and URLs are not italics', () => {
    expect(inlineMarkdown('una_variable_larga')).toEqual([t('una_variable_larga')]);
    expect(inlineMarkdown('mira https://x.com/a_b_c/*d* ya')).toEqual([
      t('mira https://x.com/a_b_c/*d* ya'),
    ]);
  });

  it('there is no formatting inside code', () => {
    expect(inlineMarkdown('`**no**`')).toEqual([
      { type: 'code', text: '**no**' },
    ] satisfies InlineNode[]);
    expect(inlineMarkdown('``con ` dentro``')).toEqual([
      { type: 'code', text: 'con ` dentro' },
    ] satisfies InlineNode[]);
  });

  it('escapes with a backslash', () => {
    expect(inlineMarkdown('\\*no es cursiva\\*')).toEqual([t('*no es cursiva*')]);
  });

  it('mentions stay in the text, to be looked for later', () => {
    expect(inlineMarkdown('**<@123>**')).toEqual([
      { type: 'bold', children: [t('<@123>')] },
    ] satisfies InlineNode[]);
  });
});

describe('markdown', () => {
  it('without any Markdown, a paragraph as is', () => {
    expect(markdown('hola\nqué tal')).toEqual([
      { type: 'paragraph', children: [t('hola\nqué tal')] },
    ] satisfies MarkdownBlock[]);
  });

  it('headings, lists, quotes and code blocks', () => {
    const text = [
      '# Bienvenida',
      'Texto con **negrita**',
      '- uno',
      '- dos',
      '1. primero',
      '2. segundo',
      '> citado',
      '> sigue',
      '```js',
      'const a = 1; // **no**',
      '```',
    ].join('\n');
    expect(markdown(text)).toEqual([
      { type: 'heading', level: 1, children: [t('Bienvenida')] },
      {
        type: 'paragraph',
        children: [t('Texto con '), { type: 'bold', children: [t('negrita')] }],
      },
      { type: 'list', ordered: false, start: 1, items: [[t('uno')], [t('dos')]] },
      { type: 'list', ordered: true, start: 1, items: [[t('primero')], [t('segundo')]] },
      { type: 'quote', blocks: [{ type: 'paragraph', children: [t('citado\nsigue')] }] },
      { type: 'codeBlock', language: 'js', text: 'const a = 1; // **no**' },
    ] satisfies MarkdownBlock[]);
  });

  it('an unclosed fence is not code', () => {
    expect(markdown('```\nhola')).toEqual([
      { type: 'paragraph', children: [t('```\nhola')] },
    ] satisfies MarkdownBlock[]);
  });

  it('#channel or #hashtag without a space is not a heading', () => {
    expect(markdown('#rules primero')).toEqual([
      { type: 'paragraph', children: [t('#rules primero')] },
    ] satisfies MarkdownBlock[]);
  });

  it('blank lines are kept inside the paragraph', () => {
    expect(markdown('**A**\n\nB')).toEqual([
      { type: 'paragraph', children: [{ type: 'bold', children: [t('A')] }, t('\n\nB')] },
    ] satisfies MarkdownBlock[]);
  });
});

describe('stripMarkdown', () => {
  it('removes the marks and hides the spoilers', () => {
    expect(stripMarkdown('**Hola** _a_ ||secreto|| `x`')).toBe(`Hola a ${HIDDEN_SPOILER} x`);
    expect(stripMarkdown('# Título\n- uno\n> cita')).toBe('Título\nuno\ncita');
  });
});

describe('timestamps', () => {
  it('each style, and without one, "f"', () => {
    expect(inlineMarkdown('a las <t:1735689600:t> y <t:1735689600>')).toEqual([
      t('a las '),
      { type: 'timestamp', unix: 1735689600, style: 't' },
      t(' y '),
      { type: 'timestamp', unix: 1735689600, style: 'f' },
    ] satisfies InlineNode[]);
    for (const style of ['t', 'T', 'd', 'D', 'f', 'F', 'R'] as const) {
      expect(inlineMarkdown(`<t:-60:${style}>`)).toEqual([
        { type: 'timestamp', unix: -60, style },
      ] satisfies InlineNode[]);
    }
  });

  it('inside formatting, and the `_` around it still close', () => {
    expect(inlineMarkdown('**<t:1:R>**')).toEqual([
      { type: 'bold', children: [{ type: 'timestamp', unix: 1, style: 'R' }] },
    ] satisfies InlineNode[]);
    expect(inlineMarkdown('_<t:1:R>_')).toEqual([
      { type: 'italic', children: [{ type: 'timestamp', unix: 1, style: 'R' }] },
    ] satisfies InlineNode[]);
  });

  it('what is not a timestamp stays as text', () => {
    expect(inlineMarkdown('<t:abc> <t:1:x> <t:1:RR> <t:> t:1')).toEqual([
      t('<t:abc> <t:1:x> <t:1:RR> <t:> t:1'),
    ]);
    // Beyond what a date reaches, there's no date to write.
    expect(inlineMarkdown('<t:9999999999999>')).toEqual([t('<t:9999999999999>')]);
  });

  it('not inside code, nor escaped', () => {
    expect(inlineMarkdown('`<t:1:R>`')).toEqual([
      { type: 'code', text: '<t:1:R>' },
    ] satisfies InlineNode[]);
    expect(markdown('```\n<t:1:R>\n```')).toEqual([
      { type: 'codeBlock', language: null, text: '<t:1:R>' },
    ] satisfies MarkdownBlock[]);
  });

  it('a message with only a timestamp goes through the tokenizer', () => {
    expect(markdown('<t:1735689600:R>')).toEqual([
      { type: 'paragraph', children: [{ type: 'timestamp', unix: 1735689600, style: 'R' }] },
    ] satisfies MarkdownBlock[]);
  });
});

describe('subtext', () => {
  it('`-# ` at the start of a line, one block per line', () => {
    expect(markdown('Hola\n-# editado por **Ana**\n-# hace un rato\nadiós')).toEqual([
      { type: 'paragraph', children: [t('Hola')] },
      {
        type: 'subtext',
        children: [t('editado por '), { type: 'bold', children: [t('Ana')] }],
      },
      { type: 'subtext', children: [t('hace un rato')] },
      { type: 'paragraph', children: [t('adiós')] },
    ] satisfies MarkdownBlock[]);
  });

  it('needs the space, the start of the line and something after it', () => {
    expect(markdown('-#nada')).toEqual([
      { type: 'paragraph', children: [t('-#nada')] },
    ] satisfies MarkdownBlock[]);
    expect(markdown('a -# b')).toEqual([
      { type: 'paragraph', children: [t('a -# b')] },
    ] satisfies MarkdownBlock[]);
    expect(markdown('-# ')).toEqual([
      { type: 'paragraph', children: [t('-# ')] },
    ] satisfies MarkdownBlock[]);
    expect(markdown('\\-# no')).toEqual([
      { type: 'paragraph', children: [t('-# no')] },
    ] satisfies MarkdownBlock[]);
  });

  it('inside a quote, and with a timestamp', () => {
    expect(markdown('> -# <t:1:R>')).toEqual([
      {
        type: 'quote',
        blocks: [{ type: 'subtext', children: [{ type: 'timestamp', unix: 1, style: 'R' }] }],
      },
    ] satisfies MarkdownBlock[]);
  });

  it('is not a list item nor a heading', () => {
    expect(markdown('- uno\n-# nota')).toEqual([
      { type: 'list', ordered: false, start: 1, items: [[t('uno')]] },
      { type: 'subtext', children: [t('nota')] },
    ] satisfies MarkdownBlock[]);
  });
});

describe('stripMarkdown with timestamps and subtext', () => {
  it('writes each timestamp with the given function, and without it, the markup', () => {
    const text = '-# **Quedada** el <t:1735689600:D>, <t:1735689600>';
    expect(stripMarkdown(text)).toBe('Quedada el <t:1735689600:D>, <t:1735689600:f>');
    expect(
      stripMarkdown(text, { timestamp: ({ unix, style }) => `[${String(unix)} ${style}]` }),
    ).toBe('Quedada el [1735689600 D], [1735689600 f]');
  });
});

import { describe, expect, it } from 'vitest';

import { MASK_CLOSE, MASK_OPEN, extractMaskedLinks, splitMaskedLinks } from './masked-links.js';

const marker = (index: number) => `${MASK_OPEN}${String(index)}${MASK_CLOSE}`;

describe('masked links in rich embeds', () => {
  it('takes them out, GitHub’s commit lines included (a code span inside the label)', () => {
    const { text, links } = extractMaskedLinks(
      '[`1a6f3b5`](https://github.com/o/r/commit/1a6f3b5) Fix it - octocat\n[docs](https://docs.klang.gg/webhooks/)',
    );
    expect(text).toBe(`${marker(0)} Fix it - octocat\n${marker(1)}`);
    expect(links).toEqual([
      { label: '`1a6f3b5`', url: 'https://github.com/o/r/commit/1a6f3b5' },
      { label: 'docs', url: 'https://docs.klang.gg/webhooks/' },
    ]);
  });

  it('only http and https: the rest stays as written', () => {
    for (const raw of ['[x](javascript:alert(1))', '[x](data:text/html,hi)', '[x](ftp://a.b/c)']) {
      expect(extractMaskedLinks(raw)).toEqual({ text: raw, links: [] });
    }
  });

  it('a link inside code stays code', () => {
    const inline = 'see `[a](https://x.example)` and ```\n[b](https://y.example)\n```';
    expect(extractMaskedLinks(inline)).toEqual({ text: inline, links: [] });
  });

  it('markers someone wrote are dropped, so no link can be forged', () => {
    const { text, links } = extractMaskedLinks(`${marker(0)} hi [a](https://a.example)`);
    expect(text).toBe(`0 hi ${marker(0)}`);
    expect(links).toHaveLength(1);
  });

  it('splits the text around its markers', () => {
    const links = [{ label: 'a', url: 'https://a.example/' }];
    expect(splitMaskedLinks(`x ${marker(0)} y ${marker(5)}`, links)).toEqual([
      { type: 'text', text: 'x ' },
      { type: 'link', link: links[0] },
      { type: 'text', text: ' y ' },
    ]);
  });
});

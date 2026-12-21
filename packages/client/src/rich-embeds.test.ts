import { describe, expect, it } from 'vitest';

import { embedFieldColumns, embedFieldRows, richEmbedImages } from './rich-embeds.js';

const field = (name: string, inline: boolean) => ({ name, value: name, inline });
const names = (rows: { name: string }[][]) => rows.map((row) => row.map((f) => f.name));

describe('a rich embed’s fields', () => {
  it('puts inline ones side by side, up to three, and any other on its own row', () => {
    const fields = [
      field('a', true),
      field('b', true),
      field('c', false),
      field('d', true),
      field('e', true),
      field('f', true),
      field('g', true),
    ];
    expect(names(embedFieldRows(fields))).toEqual([['a', 'b'], ['c'], ['d', 'e', 'f'], ['g']]);
  });

  it('with fewer columns, fewer side by side; with one, each on its own row', () => {
    const fields = [field('a', true), field('b', true), field('c', true)];
    expect(names(embedFieldRows(fields, 2))).toEqual([['a', 'b'], ['c']]);
    expect(names(embedFieldRows(fields, 1))).toEqual([['a'], ['b'], ['c']]);
    expect(embedFieldRows([])).toEqual([]);
  });

  it('fits as many columns as the card’s width allows', () => {
    expect(embedFieldColumns(200)).toBe(1);
    expect(embedFieldColumns(300)).toBe(2);
    expect(embedFieldColumns(480)).toBe(3);
  });
});

describe('a rich embed’s pictures', () => {
  it('load through the image proxy, and only what Klang shows', () => {
    const images = richEmbedImages({
      image: { url: 'https://example.com/a.png', proxyUrl: 'https://img.test/a' },
      thumbnail: { url: 'http://example.com/b.png' },
      author: { name: 'GitHub', iconUrl: 'https://example.com/c.png' },
      footer: { text: 'f' },
    });
    expect(images).toEqual({
      image: 'https://img.test/a',
      thumbnail: undefined,
      authorIcon: 'https://example.com/c.png',
      footerIcon: undefined,
    });
  });
});

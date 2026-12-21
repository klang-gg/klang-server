import type { Message } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  EMBED_WAIT_MS,
  embedBarColor,
  expectedEmbedLinks,
  isImageOnly,
  remainingEmbedWait,
  shownImage,
} from './embeds.js';

const PROXIED =
  'https://img.klangcdn.com/c2eZnZsDz69AY4lH_6C-JA/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw';

describe('shownImage (the image proxy, 0.0.25)', () => {
  it('loads the proxy’s address when the API gives one', () => {
    expect(shownImage('https://example.com/a.png', PROXIED)).toBe(PROXIED);
  });

  it('without the proxy configured, the website’s, as before', () => {
    expect(shownImage('https://example.com/a.png', undefined)).toBe('https://example.com/a.png');
  });

  it('nothing that Klang doesn’t show, even with an address', () => {
    expect(shownImage(undefined, PROXIED)).toBeUndefined();
    expect(shownImage('https://192.168.1.1/a.png', undefined)).toBeUndefined();
    expect(shownImage('https://cdn.discordapp.com/avatars/1/a.png', PROXIED)).toBeUndefined();
    expect(shownImage('http://example.com/a.png', undefined)).toBeUndefined();
  });

  it('a message’s own file (an embed’s attachment://, 0.0.27): its CDN address, as the API gives it', () => {
    const own = 'http://localhost:9000/klang-attachments/adjuntos/1/2-secret';
    expect(shownImage(own, own)).toBe(own);
    // Only when the API says so: the same URL without it is just an image Klang doesn't show.
    expect(shownImage(own, undefined)).toBeUndefined();
  });
});

describe('embedBarColor', () => {
  it('the site’s colour, unless it’s almost white or almost black', () => {
    expect(embedBarColor(0xff0000)).toBe('#ff0000');
    expect(embedBarColor(0x0a66c2)).toBe('#0a66c2');
    expect(embedBarColor(0xffffff)).toBeNull();
    expect(embedBarColor(0x050505)).toBeNull();
    expect(embedBarColor(null)).toBeNull();
  });
});

const message = (over: Partial<Message>): Message =>
  ({
    id: '100',
    content: '',
    embeds: null,
    flags: 0,
    deletedAt: null,
    createdAt: '2026-12-07T10:00:00.000Z',
    ...over,
  }) as Message;

describe('previews on their way', () => {
  it('the links that will get one, while the server computes them', () => {
    const m = message({ content: 'look https://example.com/a and https://klang.gg/x' });
    expect(expectedEmbedLinks(m, ['https://klang.gg'])).toEqual(['https://example.com/a']);
    expect(expectedEmbedLinks({ ...m, embeds: [] }, [])).toEqual([]);
  });

  it('waits a while after sending, and no more', () => {
    const sent = Date.parse('2026-12-07T10:00:00.000Z');
    expect(remainingEmbedWait(message({}), sent + 1000)).toBe(EMBED_WAIT_MS - 1000);
    expect(remainingEmbedWait(message({}), sent + EMBED_WAIT_MS + 1)).toBe(0);
  });
});

describe('isImageOnly', () => {
  const image = {
    url: 'https://example.com/a.png',
    type: 'image' as const,
    siteName: null,
    title: null,
    description: null,
    color: null,
    author: null,
    image: { url: 'https://example.com/a.png', width: 10, height: 10, large: true },
    video: null,
  };
  it('a message that is only an image’s URL', () => {
    expect(isImageOnly({ content: ' https://example.com/a.png ', embeds: [image] })).toBe(true);
    expect(isImageOnly({ content: 'see https://example.com/a.png', embeds: [image] })).toBe(false);
    expect(isImageOnly({ content: 'https://example.com/a.png', embeds: null })).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';

import {
  MAX_EMBEDS,
  MessageFlag,
  timestampSeconds,
  tokenizeLinks,
  playerUrl,
  urlsForEmbeds,
  videoFromUrl,
  embedsSuppressed,
  type LinkToken,
} from './links.js';

describe('tokenizeLinks', () => {
  it('splits the text into text and links', () => {
    expect(tokenizeLinks('mira https://ejemplo.com/a?b=1 y dime')).toEqual([
      { type: 'text', text: 'mira ' },
      { type: 'link', url: 'https://ejemplo.com/a?b=1', suppressed: false },
      { type: 'text', text: ' y dime' },
    ] satisfies LinkToken[]);
  });

  it('leaves out the sentence punctuation and the outer parenthesis', () => {
    expect(tokenizeLinks('¿Has visto https://ejemplo.com/a?')[1]).toMatchObject({
      url: 'https://ejemplo.com/a',
    });
    expect(tokenizeLinks('(en https://es.wikipedia.org/wiki/Klang)')[1]).toMatchObject({
      url: 'https://es.wikipedia.org/wiki/Klang',
    });
    expect(tokenizeLinks('https://es.wikipedia.org/wiki/Klang_(música).')[0]).toMatchObject({
      url: 'https://es.wikipedia.org/wiki/Klang_(música)',
    });
  });

  it('a link between angle brackets is painted without them and gets no preview', () => {
    expect(tokenizeLinks('esto <https://ejemplo.com> no')).toEqual([
      { type: 'text', text: 'esto ' },
      { type: 'link', url: 'https://ejemplo.com', suppressed: true },
      { type: 'text', text: ' no' },
    ] satisfies LinkToken[]);
  });

  it('only http and https: no javascript: nor anything without a host', () => {
    expect(tokenizeLinks('javascript:alert(1)')).toEqual([
      { type: 'text', text: 'javascript:alert(1)' },
    ]);
    expect(tokenizeLinks('https:// nada').every((t) => t.type === 'text')).toBe(true);
  });

  it('does not swallow the mentions next to it', () => {
    expect(tokenizeLinks('https://e.com<@123>')[0]).toMatchObject({ url: 'https://e.com' });
  });
});

describe('urlsForEmbeds', () => {
  it('in order, without repeats and five at most', () => {
    const urls = Array.from({ length: 7 }, (_, i) => `https://e${String(i)}.com`);
    expect(urlsForEmbeds([...urls, urls[0]].join(' '))).toEqual(urls.slice(0, MAX_EMBEDS));
  });

  it('without the bracketed ones, the ones inside code or a KLIPY GIF', () => {
    expect(urlsForEmbeds('<https://a.com> `https://b.com` https://c.com')).toEqual([
      'https://c.com',
    ]);
    expect(urlsForEmbeds('```\nhttps://b.com\n```')).toEqual([]);
    expect(urlsForEmbeds('https://static.klipy.com/md/p1.mp4#480x270')).toEqual([]);
  });

  it('without the app own ones: a Klang invite has its own card', () => {
    expect(
      urlsForEmbeds('ven https://klang.app/invite/abcd2345 y mira https://e.com', [
        'https://klang.app',
      ]),
    ).toEqual(['https://e.com']);
    // The old form is also the app's.
    expect(
      urlsForEmbeds('ven https://klang.app/invitacion/abcd2345 y mira https://e.com', [
        'https://klang.app',
      ]),
    ).toEqual(['https://e.com']);
  });
});

describe('videoFromUrl', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', null],
    ['https://youtube.com/watch?v=dQw4w9WgXcQ&t=42', 42],
    ['https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s', 90],
    ['https://youtu.be/dQw4w9WgXcQ?t=90', 90],
    ['https://www.youtube.com/shorts/dQw4w9WgXcQ', null],
    ['https://www.youtube.com/live/dQw4w9WgXcQ?t=1h2m3s', 3723],
    ['https://www.youtube.com/embed/dQw4w9WgXcQ?start=10', 10],
  ])('recognises %s', (url, start) => {
    expect(videoFromUrl(url)).toEqual({ provider: 'youtube', id: 'dQw4w9WgXcQ', start });
  });

  it('recognises Vimeo, with its #t=', () => {
    expect(videoFromUrl('https://vimeo.com/76979871')).toEqual({
      provider: 'vimeo',
      id: '76979871',
      start: null,
    });
    expect(videoFromUrl('https://vimeo.com/channels/staffpicks/76979871#t=30s')).toMatchObject({
      id: '76979871',
      start: 30,
    });
  });

  it('what is not a video, null', () => {
    for (const url of [
      'https://www.youtube.com/',
      'https://www.youtube.com/watch?v=corto',
      'https://www.youtube.com/@canal',
      'https://youtube.com.malo.com/watch?v=dQw4w9WgXcQ',
      'https://vimeo.com/about',
      'nada',
    ]) {
      expect(videoFromUrl(url)).toBeNull();
    }
  });
});

describe('timestampSeconds', () => {
  it('understands the forms of t=', () => {
    expect(timestampSeconds('42')).toBe(42);
    expect(timestampSeconds('42s')).toBe(42);
    expect(timestampSeconds('2m')).toBe(120);
    expect(timestampSeconds('1h1s')).toBe(3601);
    expect(timestampSeconds('')).toBeNull();
    expect(timestampSeconds('mañana')).toBeNull();
    expect(timestampSeconds(null)).toBeNull();
  });
});

describe('playerUrl', () => {
  it('YouTube goes through youtube-nocookie.com, autoplaying and from its second', () => {
    expect(playerUrl({ provider: 'youtube', id: 'dQw4w9WgXcQ', start: 42 })).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=42',
    );
    expect(playerUrl({ provider: 'youtube', id: 'dQw4w9WgXcQ', start: null })).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0',
    );
  });

  it('Vimeo, without tracking', () => {
    expect(playerUrl({ provider: 'vimeo', id: '76979871', start: 30 })).toBe(
      'https://player.vimeo.com/video/76979871?autoplay=1&dnt=1#t=30s',
    );
  });
});

it('vistasPreviasQuitadas checks its flags bit', () => {
  expect(embedsSuppressed(0)).toBe(false);
  expect(embedsSuppressed(MessageFlag.SUPPRESS_EMBEDS)).toBe(true);
  expect(embedsSuppressed(1 | MessageFlag.SUPPRESS_EMBEDS)).toBe(true);
});

import { describe, expect, it } from 'vitest';

import { klipyPage } from './klipy-format.js';

const formats = (base: string, width: number, height: number) => ({
  gif: { url: `${base}.gif`, width, height, size: 1000 },
  webp: { url: `${base}.webp`, width, height, size: 500 },
  mp4: { url: `${base}.mp4`, width, height, size: 300 },
  jpg: { url: `${base}.jpg`, width, height, size: 100 },
});

const gif = (id: number) => ({
  id,
  slug: `gif-${String(id)}`,
  title: `Perro ${String(id)}`,
  type: 'gif',
  file: {
    hd: formats(`https://static.klipy.com/hd/${String(id)}`, 640, 360),
    md: formats(`https://static.klipy.com/md/${String(id)}`, 480, 270),
    sm: formats(`https://static.klipy.com/sm/${String(id)}`, 220, 124),
    xs: formats(`https://static.klipy.com/xs/${String(id)}`, 90, 50),
  },
});

describe('klipyPage', () => {
  it('sends the md as MP4, shows the sm as MP4 and the small JPG while loading', () => {
    const page = klipyPage(
      { result: true, data: { data: [gif(1)], current_page: 1, per_page: 24, has_next: true } },
      1,
    );
    expect(page).toEqual({
      gifs: [
        {
          id: '1',
          title: 'Perro 1',
          url: 'https://static.klipy.com/md/1.mp4',
          preview: 'https://static.klipy.com/sm/1.mp4',
          poster: 'https://static.klipy.com/sm/1.jpg',
          width: 480,
          height: 270,
        },
      ],
      next: 2,
    });
  });

  it('whatever is not a GIF (an ad) or comes without files is left out', () => {
    const page = klipyPage(
      {
        data: {
          data: [{ id: 9, type: 'ad', content: '<div/>' }, { id: 8, title: 'roto' }, gif(2)],
          has_next: false,
        },
      },
      3,
    );
    expect(page.gifs.map((g) => g.id)).toEqual(['2']);
    expect(page.next).toBeNull();
  });

  it('a response with a different shape does not go unnoticed', () => {
    expect(() => klipyPage({ results: [] }, 1)).toThrow();
  });
});

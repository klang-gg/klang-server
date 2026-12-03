import { describe, expect, it } from 'vitest';

import { BoundedCache, isAnimatedImage } from './still-image.js';

describe('isAnimatedImage', () => {
  it('recognises a GIF by its path extension', () => {
    expect(isAnimatedImage('https://cdn.klangcdn.com/avatars/1/2.gif')).toBe(true);
    expect(isAnimatedImage('https://cdn.klangcdn.com/avatars/1/2.GIF')).toBe(true);
    expect(isAnimatedImage('http://localhost:9000/klang-attachments/iconos/1/2.gif?v=3')).toBe(
      true,
    );
    expect(isAnimatedImage('https://cdn.klangcdn.com/avatars/1/2.gif#x')).toBe(true);
  });

  it('recognises what the API marked as animated (a_), whatever the format', () => {
    expect(isAnimatedImage('https://cdn.klangcdn.com/iconos/1/a_2.webp')).toBe(true);
    expect(isAnimatedImage('https://cdn.klangcdn.com/banners/1/a_2.png?v=1')).toBe(true);
    expect(isAnimatedImage('https://cdn.klangcdn.com/a_x/2.webp')).toBe(false);
  });

  it('everything else is still', () => {
    expect(isAnimatedImage('https://cdn.klangcdn.com/avatars/1/2.webp')).toBe(false);
    expect(isAnimatedImage('https://cdn.klangcdn.com/avatars/1/2.png')).toBe(false);
    expect(isAnimatedImage('https://cdn.klangcdn.com/gif/2.png')).toBe(false);
    expect(isAnimatedImage('https://cdn.klangcdn.com/a.png?f=.gif')).toBe(false);
    expect(isAnimatedImage(null)).toBe(false);
    expect(isAnimatedImage(undefined)).toBe(false);
    expect(isAnimatedImage('')).toBe(false);
  });

  it('a local preview is left alone; a data: GIF is not', () => {
    expect(isAnimatedImage('blob:http://localhost/123')).toBe(false);
    expect(isAnimatedImage('data:image/gif;base64,R0lGOD')).toBe(true);
    expect(isAnimatedImage('data:image/png;base64,iVBOR')).toBe(false);
  });
});

describe('BoundedCache', () => {
  it('does not exceed the limit and evicts the least recently used', () => {
    const evicted: string[] = [];
    const cache = new BoundedCache<string, number>(2, (key) => evicted.push(key));
    cache.set('a', 1);
    cache.set('b', 2);
    cache.get('a');
    cache.set('c', 3);
    expect(cache.size).toBe(2);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
    expect(evicted).toEqual(['b']);
  });

  it('peek does not count as use', () => {
    const cache = new BoundedCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.peek('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.has('a')).toBe(false);
  });

  it('changing a value releases the previous one', () => {
    const evicted: number[] = [];
    const cache = new BoundedCache<string, number>(5, (_, value) => evicted.push(value));
    cache.set('a', 1);
    cache.set('a', 2);
    expect(evicted).toEqual([1]);
    expect(cache.get('a')).toBe(2);
    expect(cache.size).toBe(1);
  });

  it('does not evict what is in use, even if it exceeds the limit for a while', () => {
    const inUse = new Set(['a', 'b']);
    const cache = new BoundedCache<string, number>(2, undefined, (key) => !inUse.has(key));
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    // The only thing that could be evicted is what just came in, which is about to be used.
    expect(cache.size).toBe(3);
    expect(cache.has('c')).toBe(true);
    inUse.clear();
    cache.set('d', 4);
    expect(cache.size).toBe(2);
    expect(cache.has('a')).toBe(false);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('d')).toBe(true);
  });

  it('with heavy churn it stays at the limit', () => {
    const cache = new BoundedCache<number, number>(10);
    for (let i = 0; i < 1000; i++) cache.set(i, i);
    expect(cache.size).toBe(10);
    expect(cache.has(999)).toBe(true);
    expect(cache.has(989)).toBe(false);
  });
});

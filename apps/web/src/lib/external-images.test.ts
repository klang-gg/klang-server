import { describe, expect, it } from 'vitest';

import { shownImage } from './external-images.js';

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

import { describe, expect, it } from 'vitest';

import { stickerNameFromFile } from './stickers.js';

// Which servers have stickers and the picker's sections are @klang/client's (stickers.test.ts).
describe('server stickers on the client', () => {
  it('the name comes from the file: without extension, with spaces, and 30 at most', () => {
    expect(stickerNameFromFile('gato-contento.png')).toBe('gato contento');
    expect(stickerNameFromFile('mi__sticker   nuevo.webp')).toBe('mi sticker nuevo');
    expect(stickerNameFromFile('ñandú feliz.gif')).toBe('ñandú feliz');
    expect(stickerNameFromFile(`${'a'.repeat(40)}.png`)).toHaveLength(30);
    expect(stickerNameFromFile('x.png')).toBe('Sticker');
  });
});

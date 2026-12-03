import type { Server, ServerSticker } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { stickerNameFromFile, serversWithStickers } from './stickers.js';

function server(id: string, stickers: ServerSticker[]): Server {
  return { id, name: id, stickers } as unknown as Server;
}

describe('server stickers on the client', () => {
  it('only the servers that have some, in the rail order', () => {
    const one = server('1', [{ id: '11', name: 'Gato', emoji: '😺', animated: false }]);
    const two = server('2', [{ id: '21', name: 'Perro', emoji: '🐶', animated: true }]);
    expect(serversWithStickers([one, server('3', []), two]).map((s) => s.server.id)).toEqual([
      '1',
      '2',
    ]);
  });

  it('the name comes from the file: without extension, with spaces, and 30 at most', () => {
    expect(stickerNameFromFile('gato-contento.png')).toBe('gato contento');
    expect(stickerNameFromFile('mi__sticker   nuevo.webp')).toBe('mi sticker nuevo');
    expect(stickerNameFromFile('ñandú feliz.gif')).toBe('ñandú feliz');
    expect(stickerNameFromFile(`${'a'.repeat(40)}.png`)).toHaveLength(30);
    expect(stickerNameFromFile('x.png')).toBe('Sticker');
  });
});

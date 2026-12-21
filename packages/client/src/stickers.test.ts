import type { Server, ServerSticker } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  serversWithStickers,
  stickerSections,
  stickerToSend,
  type StickerSection,
} from './stickers.js';

function server(id: string, stickers: ServerSticker[]): Server {
  return { id, name: `Server ${id}`, stickers } as unknown as Server;
}

const cat: ServerSticker = { id: '11', name: 'Gato', emoji: '😺', animated: false };
const laugh: ServerSticker = { id: '12', name: 'Risa', emoji: '😂', animated: true };
const dog: ServerSticker = { id: '21', name: 'Perro', emoji: '🐶', animated: true };
const lol: ServerSticker = { id: '22', name: 'Jaja', emoji: '😂', animated: false };

const one = server('1', [cat, laugh]);
const two = server('2', [dog, lol]);
const mine = serversWithStickers([one, server('3', []), two]);

const shape = (sections: readonly StickerSection[]) =>
  sections.map((s) => [s.server.id, s.stickers.map((sticker) => sticker.id)]);

describe('the stickers you can send', () => {
  it('only the servers that have some, in the rail order', () => {
    expect(mine.map((s) => s.server.id)).toEqual(['1', '2']);
  });

  it('all of them, by server, with nothing searched', () => {
    expect(shape(stickerSections(mine, null, ''))).toEqual([
      ['1', ['11', '12']],
      ['2', ['21', '22']],
    ]);
  });

  it("a tab shows only its server's, and an unknown one shows all", () => {
    expect(shape(stickerSections(mine, '2', ''))).toEqual([['2', ['21', '22']]]);
    expect(shape(stickerSections(mine, 'gone', ''))).toEqual(
      shape(stickerSections(mine, null, '')),
    );
  });

  it('searching by name or by emoji leaves out the servers with no match', () => {
    expect(shape(stickerSections(mine, null, 'perr'))).toEqual([['2', ['21']]]);
    expect(shape(stickerSections(mine, null, '😂'))).toEqual([
      ['1', ['12']],
      ['2', ['22']],
    ]);
    expect(shape(stickerSections(mine, '1', 'perro'))).toEqual([]);
  });

  it('each one carries its server, to say where it comes from', () => {
    const [first] = stickerSections(mine, null, 'gato');
    expect(first?.stickers[0]?.server.name).toBe('Server 1');
  });

  it('a message carries its id and what paints it at once', () => {
    expect(stickerToSend(laugh)).toEqual({
      id: '12',
      name: 'Risa',
      description: null,
      animated: true,
    });
  });
});

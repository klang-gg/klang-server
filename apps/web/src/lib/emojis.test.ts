import type { ServerEmoji, Message, Server } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  searchEmojis,
  convertTypedEmojis,
  emojiNameFromFile,
  reactionFor,
  serversWithEmojis,
} from './emojis.js';

function server(id: string, name: string, emojis: ServerEmoji[]): Server {
  return { id, name, emojis } as unknown as Server;
}

/** A reaction, typed so that renaming its fields follows here too. */
const reaction = (expected: ReturnType<typeof reactionFor>) => expected;

const ONE = server('1', 'Uno', [
  { id: '11', name: 'gato', animated: false },
  { id: '12', name: 'baila', animated: true },
]);
const TWO = server('2', 'Dos', [
  { id: '21', name: 'gato', animated: false },
  { id: '22', name: 'Perro', animated: false },
]);
const NONE = server('3', 'Sin', []);
const MINE = serversWithEmojis([ONE, NONE, TWO]);

describe('server emojis on the client', () => {
  it('only the servers that have some, in the rail order', () => {
    expect(MINE.map((s) => s.server.id)).toEqual(['1', '2']);
  });

  it('search: first those that start like that, then those that contain it', () => {
    expect(searchEmojis(MINE, 'ga').map((e) => e.id)).toEqual(['11', '21']);
    expect(searchEmojis(MINE, 'ai').map((e) => e.id)).toEqual(['12']);
    expect(searchEmojis(MINE, 'per').map((e) => e.serverName)).toEqual(['Dos']);
  });

  it(':name: typed by hand becomes its wire form; the first in the rail wins', () => {
    expect(convertTypedEmojis('hola :gato: y :baila:', MINE)).toBe(
      'hola <:gato:11> y <a:baila:12>',
    );
    expect(convertTypedEmojis(':perro:', MINE)).toBe('<:Perro:22>');
  });

  it('does not touch code, times, already converted ones or those that do not exist', () => {
    for (const text of ['`:gato:`', '10:30:45', '<:gato:11>', ':nadie:', 'a:gato:b']) {
      expect(convertTypedEmojis(text, MINE), text).toBe(text);
    }
  });

  it('the reaction adds to the one the message already has with that emoji', () => {
    const message = {
      reactions: [{ emoji: 'gato_viejo:11', count: 2, me: true }],
    } as unknown as Message;
    expect(
      reactionFor(message, { kind: 'custom', id: '11', name: 'gato', animated: false }),
    ).toEqual(reaction({ emoji: 'gato_viejo:11', mine: true }));
    expect(
      reactionFor(message, { kind: 'custom', id: '12', name: 'baila', animated: true }),
    ).toEqual(reaction({ emoji: 'a:baila:12', mine: false }));
    expect(reactionFor(message, { kind: 'unicode', emoji: '👍' })).toEqual(
      reaction({ emoji: '👍', mine: false }),
    );
  });

  it('the name proposed for a file', () => {
    expect(emojiNameFromFile('Gato feliz.png')).toBe('Gato_feliz');
    expect(emojiNameFromFile('ñandú.gif')).toBe('nandu');
    expect(emojiNameFromFile('a.png')).toBe('emoji');
    expect(emojiNameFromFile(`${'x'.repeat(40)}.webp`)).toHaveLength(32);
  });
});

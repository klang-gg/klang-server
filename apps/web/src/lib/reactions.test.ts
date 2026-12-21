import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import i18next, { type TFunction } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';

import { reactionSentence } from './reactions.js';

/** The real Spanish (the source), with its plurals. */
let t: TFunction<'chat'>;
const list = (items: readonly string[]): string =>
  new Intl.ListFormat('es', { type: 'conjunction', style: 'long' }).format(items);

beforeAll(async () => {
  const chat = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'i18n', 'locales', 'es', 'chat.json'), 'utf8'),
  ) as Record<string, unknown>;
  const instance = i18next.createInstance();
  await instance.init({ lng: 'es', ns: ['chat'], defaultNS: 'chat', resources: { es: { chat } } });
  t = instance.getFixedT('es', 'chat');
});

describe('the tooltip sentence', () => {
  const sentence = (mine: boolean, names: string[], total: number, emoji = '👍') =>
    reactionSentence({ mine, names, total, emoji }, t, list);

  it('with one, two or three people it names them all', () => {
    expect(sentence(false, ['Ana'], 1)).toBe('Ana ha reaccionado con 👍');
    expect(sentence(false, ['Ana', 'Bea'], 2)).toBe('Ana y Bea han reaccionado con 👍');
    expect(sentence(false, ['Ana', 'Bea', 'Luis'], 3)).toBe(
      'Ana, Bea y Luis han reaccionado con 👍',
    );
  });

  it('with more, three names and the rest counted', () => {
    expect(sentence(false, ['Ana', 'Bea', 'Luis', 'Eva'], 39)).toBe(
      'Ana, Bea, Luis y 36 más han reaccionado con 👍',
    );
    expect(sentence(false, ['Ana', 'Bea', 'Luis', 'Eva'], 4)).toBe(
      'Ana, Bea, Luis y 1 más han reaccionado con 👍',
    );
  });

  it('if you have reacted, "You" goes first and leaves room for two', () => {
    expect(sentence(true, [], 1)).toBe('Has reaccionado con 👍');
    expect(sentence(true, ['Ana'], 2)).toBe('Tú y Ana habéis reaccionado con 👍');
    expect(sentence(true, ['Ana', 'Bea'], 3)).toBe('Tú, Ana y Bea habéis reaccionado con 👍');
    expect(sentence(true, ['Ana', 'Bea', 'Luis'], 40)).toBe(
      'Tú, Ana, Bea y 37 más habéis reaccionado con 👍',
    );
  });

  it('a server emoji is named by its name', () => {
    expect(sentence(false, ['Ana'], 1, 'fiesta:123')).toBe('Ana ha reaccionado con :fiesta:');
    expect(sentence(false, ['Ana'], 1, 'a:baile:456')).toBe('Ana ha reaccionado con :baile:');
  });

  it('with nobody to name yet, there is no sentence (the tooltip says it is loading)', () => {
    expect(sentence(false, [], 3)).toBeNull();
  });
});

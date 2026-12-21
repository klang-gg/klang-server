import { describe, expect, it } from 'vitest';

import { withReadableMentions } from './readable-mentions.js';

const names = {
  user: (id: string) => (id === '1' ? 'Ana' : null),
  role: (id: string) => (id === '2' ? 'Moderación' : null),
};
const unknown = { user: 'alguien', role: 'rol borrado' };

describe('withReadableMentions', () => {
  it('people and roles by their names', () => {
    expect(withReadableMentions('hola <@1>, avisa a <@&2>', names, unknown)).toBe(
      'hola @Ana, avisa a @Moderación',
    );
  });

  it('what is not known, with the words of the message’s pill', () => {
    expect(withReadableMentions('<@9> y <@&9>', names, unknown)).toBe('@alguien y @rol borrado');
  });

  it('@everyone and the rest of the text stay as they are', () => {
    expect(withReadableMentions('@everyone mirad <@1>', names, unknown)).toBe(
      '@everyone mirad @Ana',
    );
    expect(withReadableMentions('sin menciones, <#3>', names, unknown)).toBe('sin menciones, <#3>');
    expect(withReadableMentions('correo@ejemplo.com <@abc>', names, unknown)).toBe(
      'correo@ejemplo.com <@abc>',
    );
  });
});

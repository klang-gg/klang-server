import { describe, expect, it } from 'vitest';

import { toWireForm, toReadableForm, type EditNames } from './readable-edit.js';

const names: EditNames = {
  user: (id) => ({ '1': 'Ana', '9': 'Ana María' })[id] ?? null,
  role: (id) => (id === '2' ? 'Moderación' : null),
  channel: (id) => ({ '3': 'general', '5': 'test', '6': 'test' })[id] ?? null,
};

describe('editing a message without seeing its IDs', () => {
  it('mentions, channels and emojis read by their name, and come back the same on save', () => {
    const original = 'hola <@1>, <@&2> mira <#3> <:gato:44> <a:baila:45> @everyone';
    const { text, mentions } = toReadableForm(original, names);
    expect(text).toBe('hola @Ana, @Moderación mira #general :gato: :baila: @everyone');
    expect(toWireForm(text, mentions)).toBe(original);
  });

  it('what is typed while editing stays; what is deleted disappears', () => {
    const { text, mentions } = toReadableForm('<@1> y <#3>', names);
    expect(toWireForm(`${text} y más`, mentions)).toBe('<@1> y <#3> y más');
    expect(toWireForm(text.replace('@Ana', 'nadie'), mentions)).toBe('nadie y <#3>');
  });

  it('two things that would look the same: the second keeps its token', () => {
    const { text, mentions } = toReadableForm('<#5> <#6>', names);
    expect(text).toBe('#test <#6>');
    expect(toWireForm(text, mentions)).toBe('<#5> <#6>');
  });

  it('what has no known name stays as it was', () => {
    const { text, mentions } = toReadableForm('<@7> <#8>', names);
    expect(text).toBe('<@7> <#8>');
    expect(toWireForm(text, mentions)).toBe('<@7> <#8>');
  });

  it('a name that starts like another does not eat it', () => {
    const { text, mentions } = toReadableForm('<@9> <@1>', names);
    expect(text).toBe('@Ana María @Ana');
    expect(toWireForm(text, mentions)).toBe('<@9> <@1>');
  });
});

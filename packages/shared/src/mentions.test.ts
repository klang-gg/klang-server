import { describe, expect, it } from 'vitest';

import {
  MAX_MENTIONS,
  parseMentions,
  tokenizeChannelMentions,
  tokenizeMentions,
} from './mentions.js';

describe('parseMentions', () => {
  it('recognises people, roles and @everyone', () => {
    expect(parseMentions('hola <@123> y <@&456>, @everyone')).toEqual({
      userIds: ['123'],
      roleIds: ['456'],
      everyone: true,
    });
  });

  it('does not repeat someone mentioned twice', () => {
    expect(parseMentions('<@1> <@1> <@2>').userIds).toEqual(['1', '2']);
  });

  it('does not mistake a role for a person', () => {
    const result = parseMentions('<@&9>');
    expect(result.userIds).toEqual([]);
    expect(result.roleIds).toEqual(['9']);
  });

  it('an email is not @everyone', () => {
    expect(parseMentions('escribe a yo@everyone.com').everyone).toBe(false);
    expect(parseMentions('foo@everyone').everyone).toBe(false);
    expect(parseMentions('@everyoneeee').everyone).toBe(false);
  });

  it('@everyone at the start, between punctuation or at the end does count', () => {
    expect(parseMentions('@everyone').everyone).toBe(true);
    expect(parseMentions('(@everyone)').everyone).toBe(true);
    expect(parseMentions('venid, @everyone!').everyone).toBe(true);
  });

  it('what goes inside code mentions nobody', () => {
    expect(parseMentions('mira `@everyone <@1>`')).toEqual({
      userIds: [],
      roleIds: [],
      everyone: false,
    });
    expect(parseMentions('```\n@everyone <@&2>\n```').everyone).toBe(false);
  });

  it('stops at the cap of distinct mentions', () => {
    const text = Array.from({ length: MAX_MENTIONS + 20 }, (_, i) => `<@${String(i + 1)}>`).join(
      ' ',
    );
    expect(parseMentions(text).userIds).toHaveLength(MAX_MENTIONS);
  });

  it('a text without mentions mentions nothing', () => {
    expect(parseMentions('nada por aquí <@abc> <@>')).toEqual({
      userIds: [],
      roleIds: [],
      everyone: false,
    });
  });
});

describe('tokenizeMentions', () => {
  it('splits the text into pieces and mentions, in order', () => {
    expect(tokenizeMentions('hola <@1>, mira <@&2> @everyone fin')).toEqual([
      { type: 'text', text: 'hola ' },
      { type: 'user', id: '1' },
      { type: 'text', text: ', mira ' },
      { type: 'role', id: '2' },
      { type: 'text', text: ' ' },
      { type: 'everyone' },
      { type: 'text', text: ' fin' },
    ]);
  });

  it('a text without mentions is a single piece', () => {
    expect(tokenizeMentions('sin nada')).toEqual([{ type: 'text', text: 'sin nada' }]);
  });

  it('leaves the email as text', () => {
    expect(tokenizeMentions('yo@everyone.com')).toEqual([
      { type: 'text', text: 'yo@everyone.com' },
    ]);
  });
});

describe('tokenizeChannelMentions', () => {
  it('splits the text by the <#id>', () => {
    expect(tokenizeChannelMentions('lee <#123> y <#456>.')).toEqual([
      { type: 'text', text: 'lee ' },
      { type: 'channel', id: '123' },
      { type: 'text', text: ' y ' },
      { type: 'channel', id: '456' },
      { type: 'text', text: '.' },
    ]);
  });

  it('a bare #name, or an id that is not a number, stays as text', () => {
    expect(tokenizeChannelMentions('#rules <#abc>')).toEqual([
      { type: 'text', text: '#rules <#abc>' },
    ]);
  });

  it('channel mentions notify nobody', () => {
    expect(parseMentions('<#123>')).toEqual({ userIds: [], roleIds: [], everyone: false });
  });
});

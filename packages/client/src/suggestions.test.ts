import { describe, expect, it } from 'vitest';

import { toWireForm, toReadableForm } from './readable-edit.js';
import {
  appendMention,
  applyCandidate,
  mentionQuery,
  visibleEmojiName,
  type MentionCandidate,
  type MentionQuery,
} from './suggestions.js';

const all: Parameters<typeof mentionQuery>[2] = { at: true, hash: true };

/** The query that must be there at that point. */
function queryAt(text: string, cursor: number): MentionQuery {
  const query = mentionQuery(text, cursor, all);
  if (query === null) throw new Error(`no query in «${text}»`);
  return query;
}

describe('what is being searched', () => {
  it('@, # and :, with the cursor right after', () => {
    expect(mentionQuery('hola @an', 8, all)).toEqual({
      start: 5,
      query: 'an',
      sign: '@',
    } satisfies MentionQuery);
    expect(mentionQuery('mira #gen', 9, all)).toEqual({
      start: 5,
      query: 'gen',
      sign: '#',
    } satisfies MentionQuery);
    expect(mentionQuery('@', 1, all)).toEqual({
      start: 0,
      query: '',
      sign: '@',
    } satisfies MentionQuery);
    expect(mentionQuery('qué :ga', 7, all)).toEqual({
      start: 4,
      query: 'ga',
      sign: ':',
    } satisfies MentionQuery);
  });

  it('nothing if the sign is stuck to something, or if the cursor is no longer right after', () => {
    expect(mentionQuery('ana@correo', 10, all)).toBeNull();
    expect(mentionQuery('hola @ana y', 11, all)).toBeNull();
    expect(mentionQuery('hola @ana y', 9, all)?.query).toBe('ana');
    expect(mentionQuery('10:30', 5, all)).toBeNull();
  });

  it('an emoji needs two letters at least', () => {
    expect(mentionQuery(':g', 2, all)).toBeNull();
  });

  it('without channels (a DM), # suggests nothing; without people, @ neither', () => {
    expect(mentionQuery('#gen', 4, { at: true, hash: false })).toBeNull();
    expect(mentionQuery('@an', 3, { at: false, hash: true })).toBeNull();
    expect(mentionQuery(':gato', 5, { at: false, hash: false })?.sign).toBe(':');
  });
});

const general: MentionCandidate = { kind: 'channel', id: '3', name: 'general' };
const ana: MentionCandidate = { kind: 'user', id: '1', name: 'Ana' };
const otherAna: MentionCandidate = { kind: 'user', id: '7', name: 'Ana' };

function pick(
  text: string,
  candidate: MentionCandidate,
  mentions: Map<string, string>,
  onClash?: 'replace' | 'token',
) {
  const query = queryAt(text, text.length);
  return applyCandidate(text, text.length, query, candidate, mentions, onClash);
}

describe('picking a suggestion', () => {
  it('replaces what was searched with what is seen, with a space, and notes it in the map', () => {
    const mentions = new Map<string, string>();
    const result = pick('mira #gen', general, mentions);
    expect(result).toEqual({
      text: 'mira #general ',
      cursor: 14,
    } satisfies ReturnType<typeof applyCandidate>);
    expect(toWireForm(result.text, mentions)).toBe('mira <#3> ');
  });

  it('what is after the cursor stays', () => {
    const mentions = new Map<string, string>();
    const query = queryAt('hola @an y adiós', 8);
    const result = applyCandidate('hola @an y adiós', 8, query, ana, mentions);
    expect(result.text).toBe('hola @Ana  y adiós');
    expect(result.cursor).toBe(10);
  });

  it('roles, @everyone and emojis', () => {
    const mentions = new Map<string, string>();
    expect(pick('@mo', { kind: 'role', id: '2', name: 'Moderación' }, mentions).text).toBe(
      '@Moderación ',
    );
    expect(pick('@ev', { kind: 'everyone', id: 'everyone', name: 'everyone' }, mentions).text).toBe(
      '@everyone ',
    );
    const cat: MentionCandidate = { kind: 'emoji', id: '44', name: 'gato', animated: true };
    expect(pick(':ga', cat, mentions).text).toBe(':gato: ');
    expect(mentions).toEqual(
      new Map([
        ['@Moderación', '<@&2>'],
        [':gato:', '<a:gato:44>'],
      ]),
    );
  });

  it('when editing, what is picked joins the message map and on save everything comes out in its wire form', () => {
    const { text, mentions } = toReadableForm('<@1> hola', {
      user: (id) => (id === '1' ? 'Ana' : null),
      role: () => null,
      channel: () => null,
    });
    const result = pick(`${text} en #gen`, general, mentions, 'token');
    expect(result.text).toBe('@Ana hola en #general ');
    expect(toWireForm(result.text.trim(), mentions)).toBe('<@1> hola en <#3>');
  });

  it('two with the same name: the composer notes the new one; the editor leaves it with its token', () => {
    const fromComposer = new Map([['@Ana', '<@1>']]);
    expect(pick('@An', otherAna, fromComposer).text).toBe('@Ana ');
    expect(fromComposer.get('@Ana')).toBe('<@7>');

    const fromEditor = new Map([['@Ana', '<@1>']]);
    const result = pick('@Ana y @An', otherAna, fromEditor, 'token');
    expect(result.text).toBe('@Ana y <@7> ');
    expect(toWireForm(result.text, fromEditor)).toBe('<@1> y <@7> ');
  });

  it('an emoji with the name of another one from another server is seen with ~2', () => {
    const mentions = new Map<string, string>();
    expect(visibleEmojiName(mentions, { id: '1', name: 'gato', animated: false })).toBe(':gato:');
    expect(visibleEmojiName(mentions, { id: '1', name: 'gato', animated: false })).toBe(':gato:');
    expect(visibleEmojiName(mentions, { id: '2', name: 'gato', animated: false })).toBe(':gato~2:');
  });
});

describe('mentioning from a person’s menu', () => {
  it('puts their @name at the end, after a space, and it goes out in its wire form', () => {
    const mentions = new Map<string, string>();
    const text = appendMention('hello', { id: '1', name: 'Ana' }, mentions);
    expect(text).toBe('hello @Ana ');
    expect(toWireForm(text, mentions)).toBe('hello <@1> ');
  });

  it('without a second space after one, and alone in an empty field', () => {
    const mentions = new Map<string, string>();
    expect(appendMention('hi ', { id: '1', name: 'Ana' }, mentions)).toBe('hi @Ana ');
    expect(appendMention('', { id: '2', name: 'Luis' }, mentions)).toBe('@Luis ');
  });
});

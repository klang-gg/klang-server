import { describe, expect, it } from 'vitest';

import {
  filterKeyAliases,
  parseSearchQuery,
  searchMessagesSchema,
  textSearchQuery,
  contentTypeFromText,
  pinnedFromText,
  normalizeSearchText,
  searchDateRange,
  textWithoutFilters,
  highlightPieces,
  type TypedFilter,
  type SearchDateRange,
  type SearchTerm,
  type HighlightPiece,
} from './search.js';

/**
 * The search box parser. Shared by the client (chips and highlighting) and the API (the
 * Postgres query): if one splits the text differently from the other, what's highlighted
 * isn't what was found. And it's what separates what people type from a `to_tsquery`.
 */

describe('parseSearchQuery', () => {
  it('splits the words by spaces', () => {
    expect(parseSearchQuery('  hola   que tal ').terms).toEqual([
      { kind: 'word', value: 'hola' },
      { kind: 'word', value: 'que' },
      { kind: 'word', value: 'tal' },
    ] satisfies SearchTerm[]);
  });

  it('what goes between quotes is a phrase, even if the closing one is missing', () => {
    expect(parseSearchQuery('"nos vemos  luego" ya').terms).toEqual([
      { kind: 'phrase', value: 'nos vemos luego' },
      { kind: 'word', value: 'ya' },
    ] satisfies SearchTerm[]);
    expect(parseSearchQuery('"sin cerrar').terms).toEqual([
      { kind: 'phrase', value: 'sin cerrar' },
    ] satisfies SearchTerm[]);
  });

  it('takes out the filters with their position, and the rest are words', () => {
    const text = 'de:ana hola tiene:imagen';
    const { terms, filters } = parseSearchQuery(text);

    expect(terms).toEqual([{ kind: 'word', value: 'hola' }] satisfies SearchTerm[]);
    expect(filters).toEqual([
      { key: 'de', value: 'ana', start: 0, end: 6 },
      { key: 'tiene', value: 'imagen', start: 12, end: 24 },
    ] satisfies TypedFilter[]);
    expect(textWithoutFilters(text, filters)).toBe('hola');
  });

  it('keys are written with or without accents, in upper case and in their other forms', () => {
    const keys = parseSearchQuery('Después:hoy MENCIONES:luis fijados:si').filters.map(
      (filter) => filter.key,
    );
    expect(keys).toEqual(['despues', 'menciona', 'fijado']);
  });

  it('a filter without a value yet is still a filter (it is what is being typed)', () => {
    expect(parseSearchQuery('hola de:').filters).toEqual([
      { key: 'de', value: '', start: 5, end: 8 },
    ] satisfies TypedFilter[]);
  });

  it('a filter value can go between quotes', () => {
    expect(parseSearchQuery('en:"sala de estar" x').filters[0]).toMatchObject({
      key: 'en',
      value: 'sala de estar',
    } satisfies Partial<TypedFilter>);
  });

  it('a key that does not exist is one more word', () => {
    expect(parseSearchQuery('hora:12').terms).toEqual([
      { kind: 'word', value: 'hora:12' },
    ] satisfies SearchTerm[]);
  });

  it('what has neither letters nor numbers is not searched', () => {
    expect(parseSearchQuery('¿? ... — "!!"').terms).toEqual([]);
  });

  it('keeps ten terms and cuts the ones that are not words', () => {
    const many = Array.from({ length: 15 }, (_, i) => `p${String(i)}`).join(' ');
    expect(parseSearchQuery(many).terms).toHaveLength(10);
    expect(parseSearchQuery('a'.repeat(300)).terms[0]?.value).toHaveLength(64);
  });

  it('also accepts the keys of the searcher language, and the Spanish ones still work', () => {
    const alias = filterKeyAliases({
      de: 'from',
      despues: 'After',
      menciona: ['mentions', 'ment'],
    });
    expect(alias).toEqual({ from: 'de', after: 'despues', mentions: 'menciona', ment: 'menciona' });

    const { terms, filters } = parseSearchQuery('from:ana AFTER:hoy de:luis hola', alias);
    expect(filters.map((filter) => [filter.key, filter.value])).toEqual([
      ['de', 'ana'],
      ['despues', 'hoy'],
      ['de', 'luis'],
    ]);
    expect(terms).toEqual([{ kind: 'word', value: 'hola' }] satisfies SearchTerm[]);
    // Without the aliases, `from:` is one more word (what the API does with the text).
    expect(parseSearchQuery('from:ana').filters).toEqual([]);
  });

  it('the Spanish form wins if an alias matches it, and an alias with spaces is not valid', () => {
    const alias = filterKeyAliases({ menciona: 'en', tiene: 'con foto' });
    expect(alias).toEqual({ en: 'menciona' });
    expect(parseSearchQuery('en:general', alias).filters[0]?.key).toBe('en');
  });
});

describe('textSearchQuery', () => {
  it('each word of three letters or more searches by its start; all of them must be there', () => {
    expect(textSearchQuery(parseSearchQuery('canción de verano').terms)).toBe(
      "'canción':* & 'de' & 'verano':*",
    );
  });

  it('a phrase is its words in a row, whole', () => {
    expect(textSearchQuery(parseSearchQuery('"nos vemos" luego').terms)).toBe(
      "('nos' <-> 'vemos') & 'luego':*",
    );
  });

  it('what people type never arrives as Postgres operators', () => {
    const query = textSearchQuery(parseSearchQuery(`a'b & | ! <-> \\x':*`).terms);
    // Each term goes whole between single quotes, with its own doubled.
    expect(query).toBe(`'a''b' & '\\\\x'':*'`);
    expect(textSearchQuery(parseSearchQuery('hola&adiós|!x').terms)).toBe(`'hola&adiós|!x':*`);
  });

  it('without words there is no query', () => {
    expect(textSearchQuery([])).toBeNull();
    expect(textSearchQuery(parseSearchQuery('de:ana').terms)).toBeNull();
  });
});

describe('highlightPieces', () => {
  const terms = parseSearchQuery('cancion VER').terms;

  it('highlights without accents or upper case, and by the start of the word', () => {
    expect(highlightPieces('Las canciones del verano, ¿verdad?', terms)).toEqual([
      { text: 'Las ', highlighted: false },
      { text: 'canciones', highlighted: true },
      { text: ' del ', highlighted: false },
      { text: 'verano', highlighted: true },
      { text: ', ¿', highlighted: false },
      { text: 'verdad', highlighted: true },
      { text: '?', highlighted: false },
    ] satisfies HighlightPiece[]);
  });

  it('a short word is only highlighted whole', () => {
    expect(highlightPieces('de dedo', parseSearchQuery('de').terms)).toEqual([
      { text: 'de', highlighted: true },
      { text: ' dedo', highlighted: false },
    ] satisfies HighlightPiece[]);
  });

  it('without terms, the text as is', () => {
    expect(highlightPieces('hola', [])).toEqual([
      { text: 'hola', highlighted: false },
    ] satisfies HighlightPiece[]);
  });

  it('does not split accented words', () => {
    expect(highlightPieces('Ñandú', parseSearchQuery('nandu').terms)).toEqual([
      { text: 'Ñandú', highlighted: true },
    ] satisfies HighlightPiece[]);
  });
});

describe('searchDateRange', () => {
  // 10 October 2026, in the afternoon, in the searcher's local time.
  const now = new Date(2026, 9, 10, 18, 30);

  it('today and yesterday, from midnight to midnight', () => {
    expect(searchDateRange('hoy', now)).toEqual({
      from: new Date(2026, 9, 10),
      to: new Date(2026, 9, 11),
    } satisfies SearchDateRange);
    expect(searchDateRange('Ayer', now)).toEqual({
      from: new Date(2026, 9, 9),
      to: new Date(2026, 9, 10),
    } satisfies SearchDateRange);
  });

  it('day/month/year, year-month-day and day/month of this year', () => {
    const first: SearchDateRange = { from: new Date(2026, 9, 1), to: new Date(2026, 9, 2) };
    expect(searchDateRange('1/10/2026', now)).toEqual(first);
    expect(searchDateRange('2026-10-01', now)).toEqual(first);
    expect(searchDateRange('01.10', now)).toEqual(first);
  });

  it('a whole month', () => {
    expect(searchDateRange('2026-02', now)).toEqual({
      from: new Date(2026, 1, 1),
      to: new Date(2026, 2, 1),
    } satisfies SearchDateRange);
  });

  it('what is not a date, is not', () => {
    expect(searchDateRange('31/02/2026', now)).toBeNull();
    expect(searchDateRange('mañana por la tarde', now)).toBeNull();
    expect(searchDateRange('2026-13', now)).toBeNull();
  });
});

describe('has and pinned', () => {
  it('understands what would be typed', () => {
    expect(contentTypeFromText('Vídeos')).toBe('video');
    expect(contentTypeFromText('fotos')).toBe('image');
    expect(contentTypeFromText('inserción')).toBe('embed');
    expect(contentTypeFromText('nada')).toBeNull();
    expect(pinnedFromText('sí')).toBe(true);
    expect(pinnedFromText('no')).toBe(false);
    expect(pinnedFromText('quizá')).toBeNull();
  });

  it('normalizar removes accents and upper case, like unaccent', () => {
    expect(normalizeSearchText('ÁRBOL Ñu')).toBe('arbol nu');
  });
});

describe('searchMessagesSchema', () => {
  it('lists go comma-separated, with their cap', () => {
    const query = searchMessagesSchema.parse({ authorId: '1,2', has: 'image,link' });
    expect(query.authorId).toEqual(['1', '2']);
    expect(query.has).toEqual(['image', 'link']);
    expect(query.sort).toBe('recent');
    expect(query.limit).toBe(25);

    const six = Array.from({ length: 6 }, (_, i) => String(i + 1)).join(',');
    expect(searchMessagesSchema.safeParse({ authorId: six }).success).toBe(false);
  });

  it('without text to search nor filters, there is no search', () => {
    expect(searchMessagesSchema.safeParse({}).success).toBe(false);
    expect(searchMessagesSchema.safeParse({ content: '¿?' }).success).toBe(false);
    expect(searchMessagesSchema.safeParse({ pinned: 'true' }).success).toBe(true);
  });

  it('a cursor is an id, or a score and an id', () => {
    expect(searchMessagesSchema.safeParse({ content: 'a', cursor: '123' }).success).toBe(true);
    expect(searchMessagesSchema.safeParse({ content: 'a', cursor: '0.0607927:123' }).success).toBe(
      true,
    );
    expect(searchMessagesSchema.safeParse({ content: 'a', cursor: '1 OR 1=1' }).success).toBe(
      false,
    );
  });

  it('no content types that do not exist nor more than 25 per page get through', () => {
    expect(searchMessagesSchema.safeParse({ has: 'virus' }).success).toBe(false);
    expect(searchMessagesSchema.safeParse({ content: 'a', limit: '26' }).success).toBe(false);
  });
});

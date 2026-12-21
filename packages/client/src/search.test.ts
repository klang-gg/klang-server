import {
  ErrorCode,
  searchDateRange,
  type GuildMember,
  type Message,
  type SearchResult,
} from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import {
  QUICK_FILTERS,
  channelsStartingWith,
  chipToEdit,
  chipValue,
  clearSearchHistory,
  closeSearch,
  contentTypesStartingWith,
  dateChip,
  dateSuggestions,
  filterInProgress,
  filtersStartedBy,
  hasQuickFilter,
  isEmptyQuery,
  languageFormsFrom,
  loadSearchHistory,
  placeSearch,
  queryAsText,
  readableDateOptions,
  resolveTypedSearch,
  searchFailure,
  searchPagePath,
  searchParamsOf,
  searchResultCount,
  searchResultRows,
  searchableMembers,
  searchablePeople,
  setHideBlocked,
  submitSearch,
  textWithoutFilter,
  toggleQuickFilter,
  useSearch,
  wordInProgress,
  type ResolveContext,
  type SearchChip,
  type SearchFormKey,
  type SearchableUser,
} from './search.js';
import { useTestPlatform } from './testing.js';

/** The English `search` texts the forms are read from (the web's `en/search.json`). */
const ENGLISH: Record<SearchFormKey, string> = {
  'tokens.from': 'from',
  'tokens.mentions': 'mentions',
  'tokens.has': 'has',
  'tokens.before': 'before',
  'tokens.after': 'after',
  'tokens.during': 'during',
  'tokens.in': 'in',
  'tokens.pinned': 'pinned',
  'content.link': 'link',
  'content.image': 'image',
  'content.video': 'video',
  'content.file': 'file',
  'content.embed': 'embed',
  'values.yes': 'yes',
  'values.no': 'no',
  'values.today': 'today',
  'values.yesterday': 'yesterday',
};
const forms = languageFormsFrom((key) => ENGLISH[key]);

const ANA: SearchableUser = {
  id: '10',
  name: 'Ana',
  username: 'ana',
  avatarUrl: null,
  accentColor: null,
};
const ANDRES: SearchableUser = { ...ANA, id: '11', name: 'Andrés', username: 'andres' };

const context = (users: readonly SearchableUser[] = [ANA, ANDRES]): ResolveContext => ({
  forms,
  channels: [
    { id: '20', name: 'general' },
    { id: '21', name: 'game-night' },
  ],
  searchUsers: (query) =>
    Promise.resolve(
      users.filter((user) => user.username.startsWith(query.toLowerCase().replace(/^@/u, ''))),
    ),
  readableDate: (from, to) =>
    new Intl.DateTimeFormat('en', readableDateOptions(from, to)).format(from),
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
}

describe('the language forms', () => {
  it('read the keys and values, and accept the language’s keys as aliases', () => {
    expect(forms.key.de).toBe('from');
    expect(forms.key.despues).toBe('after');
    expect(forms.content.image).toBe('image');
    expect(forms.alias).toMatchObject({ from: 'de', after: 'despues' });
  });
});

describe('the chips', () => {
  const day = searchDateRange('2026-10-31');
  if (!day) throw new Error('a date');
  const date: SearchChip = dateChip('antes', { stored: 'October 31, 2026', range: day });

  it('say their value in the language, or canonical without it', () => {
    expect(chipValue({ type: 'tiene', value: 'image' }, forms)).toBe('image');
    expect(chipValue({ type: 'fijado', value: true })).toBe('sí');
    expect(chipValue({ type: 'fijado', value: true }, forms)).toBe('yes');
    expect(chipValue({ type: 'antes', text: 'hoy', from: '', to: '' }, forms)).toBe('today');
    expect(chipValue({ type: 'en', id: '20', name: 'general' })).toBe('#general');
  });

  it('are written as text, canonical to compare and in the language to show', () => {
    const query = {
      text: ' pizza ',
      chips: [
        { type: 'de', ...ANA } as SearchChip,
        { type: 'despues', text: 'ayer', from: '', to: '' } as SearchChip,
      ],
    };
    expect(queryAsText(query)).toBe('de:Ana después:ayer pizza');
    expect(queryAsText(query, forms)).toBe('from:Ana after:yesterday pizza');
  });

  it('go back into the field to be corrected, dates as they are typed', () => {
    expect(chipToEdit(date, forms)).toBe('before:2026-10-31');
    const month = searchDateRange('2026-10');
    if (!month) throw new Error('a month');
    expect(chipToEdit(dateChip('durante', { stored: 'October 2026', range: month }), forms)).toBe(
      'during:2026-10',
    );
    expect(chipToEdit({ type: 'de', ...ANDRES, name: 'Ana María' }, forms)).toBe(
      'from:"Ana María"',
    );
  });

  it('an empty search has neither words nor chips', () => {
    expect(isEmptyQuery({ text: '  ', chips: [] })).toBe(true);
    expect(isEmptyQuery({ text: '', chips: [{ type: 'fijado', value: true }] })).toBe(false);
  });
});

describe('what travels to the API', () => {
  it('ids, types, the narrowest dates and the blocked ones left out', () => {
    const before = searchDateRange('2026-10-31');
    const after = searchDateRange('2026-10-01');
    const during = searchDateRange('2026-10');
    if (!before || !after || !during) throw new Error('dates');
    const params = searchParamsOf(
      {
        text: 'pizza night',
        chips: [
          { type: 'de', ...ANA },
          { type: 'de', ...ANDRES },
          { type: 'en', id: '20', name: 'general' },
          { type: 'tiene', value: 'image' },
          { type: 'tiene', value: 'image' },
          { type: 'fijado', value: false },
          dateChip('antes', { stored: 'x', range: before }),
          dateChip('despues', { stored: 'x', range: after }),
          dateChip('durante', { stored: 'x', range: during }),
        ],
      },
      'oldest',
      true,
    );
    expect(params.get('limit')).toBe('25');
    expect(params.get('sort')).toBe('oldest');
    expect(params.get('content')).toBe('pizza night');
    expect(params.get('authorId')).toBe('10,11');
    expect(params.get('channelId')).toBe('20');
    expect(params.get('has')).toBe('image');
    expect(params.get('pinned')).toBe('false');
    // After the 1st ended; before the 31st started (inside October).
    expect(params.get('minDate')).toBe(after.to.toISOString());
    expect(params.get('maxDate')).toBe(before.from.toISOString());
    expect(params.get('excludeBlocked')).toBe('true');
  });

  it('the next page carries its cursor', () => {
    const params = searchParamsOf({ text: 'a b', chips: [] }, 'recent', false);
    expect(searchPagePath('5', params, null)).toBe(
      '/api/v1/guilds/5/messages/search?limit=25&sort=recent&content=a+b',
    );
    expect(searchPagePath('5', params, '99')).toBe(
      '/api/v1/guilds/5/messages/search?limit=25&sort=recent&content=a+b&cursor=99',
    );
  });
});

describe('typing a search', () => {
  it('knows the filter and the word at the cursor', () => {
    const text = 'pizza from:an';
    expect(filterInProgress(text, text.length, forms.alias)).toMatchObject({
      key: 'de',
      value: 'an',
    });
    expect(filterInProgress(text, 3, forms.alias)).toBeNull();
    expect(wordInProgress('pizza fro', 9)).toEqual({ from: 6, word: 'fro' });
  });

  it('takes a picked filter out of the text', () => {
    const text = 'pizza  from:ana  night';
    const filter = filterInProgress(text, 15, forms.alias);
    if (!filter) throw new Error('a filter');
    expect(textWithoutFilter(text, filter)).toBe('pizza night');
  });

  it('offers the filters a word starts, completing from three letters', () => {
    expect(filtersStartedBy('fro', forms, false)).toEqual([{ key: 'de', completes: true }]);
    // `in:` only where there are channels; `de` (Spanish) is the start of `despues` and `de`.
    expect(filtersStartedBy('i', forms, false)).toEqual([]);
    expect(filtersStartedBy('i', forms, true)).toEqual([{ key: 'en', completes: false }]);
    expect(filtersStartedBy('de', forms, false).map((f) => f.key)).toEqual(['de', 'despues']);
  });

  it('offers content types, channels and dates', () => {
    expect(contentTypesStartingWith(forms, 'i')).toEqual(['image']);
    expect(channelsStartingWith(context().channels ?? [], 'GA')).toEqual([
      { id: '21', name: 'game-night' },
    ]);
    const dates = dateSuggestions(forms, 'to', () => 'readable');
    expect(dates.map((d) => d.stored)).toEqual(['hoy']);
    const typed = dateSuggestions(forms, '2026-12', () => 'December 2026');
    expect(typed.map((d) => d.written)).toEqual(['December 2026']);
    // Spanish works too.
    expect(dateSuggestions(forms, 'ay', () => '').map((d) => d.written)).toEqual(['yesterday']);
  });

  it('resolves what was typed into chips, the rest is the text', async () => {
    const result = await resolveTypedSearch(
      'pizza from:ana has:image in:#general pinned:yes before:2026-10-31',
      [{ type: 'menciona', ...ANDRES }],
      context(),
    );
    if ('error' in result) throw new Error(result.error);
    expect(result.query.text).toBe('pizza');
    expect(result.query.chips.map((chip) => chip.type)).toEqual([
      'menciona',
      'de',
      'tiene',
      'en',
      'fijado',
      'antes',
    ]);
    expect(result.query.chips[2]).toEqual({ type: 'tiene', value: 'image' });
    expect(result.query.chips[5]).toMatchObject({ text: 'October 31, 2026' });
  });

  it('hoy and ayer stay canonical in the chip', async () => {
    const result = await resolveTypedSearch('after:yesterday', [], context());
    if ('error' in result) throw new Error(result.error);
    expect(result.query.chips[0]).toMatchObject({ type: 'despues', text: 'ayer' });
  });

  it('stops at the first filter that can’t be resolved, saying which and what', async () => {
    expect(await resolveTypedSearch('has:pizza', [], context())).toEqual({
      error: 'content',
      value: 'pizza',
    });
    expect(await resolveTypedSearch('before:soon', [], context())).toEqual({
      error: 'date',
      value: 'soon',
    });
    expect(await resolveTypedSearch('pinned:maybe', [], context())).toEqual({
      error: 'pinned',
      value: 'maybe',
    });
    expect(await resolveTypedSearch('in:random', [], context())).toEqual({
      error: 'channel',
      value: 'random',
    });
    // Two people start with "an": neither is "an".
    expect(await resolveTypedSearch('from:an', [], context())).toEqual({
      error: 'person',
      value: 'an',
    });
    // One alone is taken.
    const one = await resolveTypedSearch('from:andr', [], context());
    expect('query' in one && one.query.chips[0]).toMatchObject({ id: '11' });
  });

  it('finds people in a conversation and members in a server', () => {
    const people = [
      { id: '1', displayName: 'Ana', username: 'ana', avatarUrl: null, accentColor: null },
      { id: '2', displayName: 'Bea', username: 'bee', avatarUrl: null, accentColor: 5 },
    ];
    expect(searchablePeople(people, '@be').map((p) => p.id)).toEqual(['2']);
    const member = (id: string, nickname: string | null, displayName: string) =>
      ({
        user: { id, displayName, username: displayName.toLowerCase(), avatarUrl: null },
        nickname,
      }) as unknown as GuildMember;
    const found = searchableMembers(
      [member('1', 'Nana', 'Ana'), member('2', null, 'Bea'), member('1', 'Nana', 'Ana')],
      'na',
    );
    expect(found).toEqual([
      { id: '1', name: 'Nana', username: 'ana', avatarUrl: null, accentColor: undefined },
    ]);
  });
});

describe('the results', () => {
  const message = (id: string, channelId: string) => ({ id, channelId }) as unknown as Message;
  const page = (messages: Message[]): SearchResult => ({
    total: null,
    capped: false,
    messages,
    nextCursor: null,
  });

  it('a server heads each run of a channel; a conversation doesn’t', () => {
    const pages = [page([message('3', 'a'), message('2', 'a')]), page([message('1', 'b')])];
    expect(searchResultRows(pages, 'server').map((row) => row.key)).toEqual([
      'channel-a-3',
      '3',
      '2',
      'channel-b-1',
      '1',
    ]);
    expect(searchResultRows(pages, 'dm').map((row) => row.kind)).toEqual([
      'message',
      'message',
      'message',
    ]);
  });

  it('say how many there are', () => {
    expect(searchResultCount(undefined, false)).toEqual({ kind: 'searching' });
    expect(searchResultCount(1000, true)).toEqual({ kind: 'moreThan', count: 1000 });
    expect(searchResultCount(0, false)).toEqual({ kind: 'none' });
    expect(searchResultCount(3, false)).toEqual({ kind: 'total', count: 3 });
  });

  it('say why they failed', () => {
    const failed = (status: number) =>
      new ApiRequestError({ code: ErrorCode.UNKNOWN_ERROR, message: 'nope' }, status);
    expect(searchFailure(failed(429))).toEqual({ kind: 'tooMany' });
    expect(searchFailure(failed(403))).toEqual({ kind: 'api', message: failed(403).message });
    expect(searchFailure(new TypeError('fetch'))).toEqual({ kind: 'offline' });
  });

  it('quick filters come and go; pinned is a single one', () => {
    const pinned = QUICK_FILTERS[0]?.token;
    const image = QUICK_FILTERS[2]?.token;
    if (!pinned || !image) throw new Error('filters');
    const base = { text: 'pizza', chips: [{ type: 'fijado', value: false } as SearchChip] };
    const withPinned = toggleQuickFilter(base, pinned);
    expect(withPinned.chips).toEqual([pinned]);
    const withImage = toggleQuickFilter(withPinned, image);
    expect(hasQuickFilter(withImage, image)).toBe(true);
    expect(toggleQuickFilter(withImage, image).chips).toEqual([pinned]);
    expect(hasQuickFilter(null, image)).toBe(false);
  });
});

describe('the state of each search', () => {
  beforeEach(() => {
    useSearch.setState({ byPlace: {}, history: [], hideBlocked: true });
  });

  it('keeps each place’s search, and closing it empties it', () => {
    useTestPlatform();
    submitSearch('g1', { text: 'pizza', chips: [] }, null);
    submitSearch('g1', { text: 'pizza', chips: [] }, null);
    expect(placeSearch('g1')).toMatchObject({ open: true, round: 2 });
    expect(placeSearch('g2').submitted).toBeNull();
    closeSearch('g1');
    expect(placeSearch('g1')).toMatchObject({ open: false, submitted: null });
  });

  it('remembers ten searches per person in the device, the same one once', () => {
    const storage = memoryStorage();
    useTestPlatform({ storage });
    for (let i = 0; i < 12; i += 1) submitSearch('g', { text: `word${String(i)}`, chips: [] }, 'u');
    submitSearch('g', { text: 'WORD5 ', chips: [] }, 'u');
    const history = useSearch.getState().history;
    expect(history).toHaveLength(10);
    expect(history[0]?.text).toBe('WORD5 ');
    expect(history.filter((query) => query.text.toLowerCase().trim() === 'word5')).toHaveLength(1);

    useSearch.setState({ history: [] });
    storage.items.set('klang:search:hide-blocked', 'false');
    loadSearchHistory('u');
    expect(useSearch.getState().history).toHaveLength(10);
    expect(useSearch.getState().hideBlocked).toBe(false);

    setHideBlocked(true);
    expect(storage.items.get('klang:search:hide-blocked')).toBe('true');
    clearSearchHistory('u');
    expect(storage.items.get('klang:search-history:u')).toBe('[]');
  });

  it('leaves out what doesn’t have a search’s shape', () => {
    const storage = memoryStorage();
    storage.items.set(
      'klang:search-history:u',
      JSON.stringify([
        { texto: 'old', fichas: [] },
        { text: 'new', chips: [{ type: 'de' }] },
      ]),
    );
    useTestPlatform({ storage });
    loadSearchHistory('u');
    expect(useSearch.getState().history.map((query) => query.text)).toEqual(['new']);
  });
});

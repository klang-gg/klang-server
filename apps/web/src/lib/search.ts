/**
 * Message search on the client (docs/00, docs/02, search).
 *
 * What's typed in the search box is split with the same parser the API uses
 * (`parseSearchQuery`, @klang/shared); the filters become already-resolved chips —who `ana`
 * is, what day `hoy` is here— and what travels to the API is ids and dates.
 *
 * The state of each search (whether it's open, what was searched, the order) lives here and
 * not in the component: when jumping to a result in another channel the conversation mounts
 * again, and the search has to stay where it was.
 *
 * Languages: the filter keys (`de:`, `tiene:`…) and their values (`imagen`, `sí`, `hoy`) are
 * written in Spanish **or** in the active language (`languageForms`, from the `search`
 * JSON). What's stored —the chips, the history— and what travels to the API is always the
 * canonical form: types, ids, dates and, in the text, only words.
 */
import {
  FILTER_KEYS,
  CONTENT_TYPE_NAMES,
  SEARCH_PAGE_SIZE,
  CONTENT_TYPES,
  filterKeyAliases,
  parseSearchQuery,
  contentTypeFromText,
  pinnedFromText,
  normalizeSearchText,
  type FilterKeyAliases,
  type FilterKey,
  type SearchSort,
  type SearchResult,
  type SearchTerm,
  type ContentType,
} from '@klang/shared';
import { infiniteQueryOptions, useInfiniteQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { create } from 'zustand';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { readItem } from './stored-item.js';

/** The dates written with words: stored like this (in Spanish) and painted translated. */
export type RelativeDate = 'hoy' | 'ayer';

/**
 * An already-resolved filter, as it's painted in its chip and as it travels to the API. It's
 * also stored in the search history (localStorage): its fields are stored data.
 */
export type SearchChip =
  | {
      readonly type: 'de' | 'menciona';
      readonly id: string;
      readonly name: string;
      readonly avatarUrl: string | null;
      readonly accentColor: number | null;
    }
  | { readonly type: 'tiene'; readonly value: ContentType }
  | {
      readonly type: 'antes' | 'despues' | 'durante';
      /**
       * What was typed or picked, to paint it: `hoy` or `ayer` (canonical, translated when
       * painting) or the already-readable date ("October 1, 2026").
       */
      readonly text: string;
      /** The period, already as instants: `hoy` doesn't change day if repeated tomorrow. */
      readonly from: string;
      readonly to: string;
    }
  | { readonly type: 'en'; readonly id: string; readonly name: string }
  | { readonly type: 'fijado'; readonly value: boolean };

/** A search. Stored in the history (localStorage): its fields are stored data. */
export interface SearchQuery {
  readonly text: string;
  readonly chips: readonly SearchChip[];
}

/**
 * Each filter's name in the i18n keys (`tokens`, `chips`, `suggestions.title` in `search`).
 * The filters are the query's syntax (`de:`, @klang/shared) and are kept in the search history,
 * so they're mapped to the keys explicitly.
 */
export const FILTER_I18N_KEY = {
  de: 'from',
  menciona: 'mentions',
  tiene: 'has',
  antes: 'before',
  despues: 'after',
  durante: 'during',
  en: 'in',
  fijado: 'pinned',
} as const satisfies Record<FilterKey, string>;

/**
 * How the filters are written in the active language, taken from the `search` JSON: what the
 * help and the chips show, and what's accepted besides the Spanish forms.
 */
export interface LanguageForms {
  /** Each key as written here, without the colon (`de`, `from`, `von`). */
  readonly key: Readonly<Record<FilterKey, string>>;
  /** For `parseSearchQuery`: the keys from here, besides the Spanish ones. */
  readonly alias: FilterKeyAliases;
  /** What each content type is called (what's written after `tiene:`). */
  readonly content: Readonly<Record<ContentType, string>>;
  readonly yes: string;
  readonly no: string;
  readonly today: string;
  readonly yesterday: string;
}

/** The forms of `t`'s language. Cheap, but it's only rebuilt when the language changes. */
export function languageForms(t: TFunction<'search'>): LanguageForms {
  const keys = Object.fromEntries(
    FILTER_KEYS.map((filter) => [filter, t(`tokens.${FILTER_I18N_KEY[filter]}`)]),
  ) as Record<FilterKey, string>;
  const content = Object.fromEntries(
    CONTENT_TYPES.map((type) => [type, t(`content.${type}`)]),
  ) as Record<ContentType, string>;
  return {
    key: keys,
    alias: filterKeyAliases(keys),
    content,
    yes: t('values.yes'),
    no: t('values.no'),
    today: t('values.today'),
    yesterday: t('values.yesterday'),
  };
}

/** What's written after `tiene:`, in this language or in Spanish. */
export function contentTypeIn(forms: LanguageForms, value: string): ContentType | null {
  const written = normalizeSearchText(value.trim());
  return (
    CONTENT_TYPES.find((type) => normalizeSearchText(forms.content[type]) === written) ??
    contentTypeFromText(value)
  );
}

/** What's written after `fijado:`, in this language or in Spanish. */
export function pinnedIn(forms: LanguageForms, value: string): boolean | null {
  const written = normalizeSearchText(value.trim());
  if (written === normalizeSearchText(forms.yes)) return true;
  if (written === normalizeSearchText(forms.no)) return false;
  return pinnedFromText(value);
}

/** `hoy` or `ayer` (in this language or in Spanish), or null if it's something else. */
export function relativeDateIn(forms: LanguageForms, value: string): RelativeDate | null {
  const written = normalizeSearchText(value.trim());
  if (written === 'hoy' || written === normalizeSearchText(forms.today)) return 'hoy';
  if (written === 'ayer' || written === normalizeSearchText(forms.yesterday)) return 'ayer';
  return null;
}

/**
 * The canonical forms, in Spanish: the ones two history searches are compared with (no matter
 * which language they were made in). They aren't shown: what's seen comes from
 * `languageForms`.
 */
const CANONICAL_KEY: Readonly<Record<FilterKey, string>> = {
  de: 'de',
  menciona: 'menciona',
  tiene: 'tiene',
  antes: 'antes',
  despues: 'después',
  durante: 'durante',
  en: 'en',
  fijado: 'fijado',
};

/**
 * What the chip says after its label: in `forms`'s language, or without them, in the
 * canonical form (for comparing and for React keys).
 */
export function chipValue(chip: SearchChip, forms: LanguageForms | null = null): string {
  switch (chip.type) {
    case 'de':
    case 'menciona':
      return chip.name;
    case 'tiene':
      return forms ? forms.content[chip.value] : CONTENT_TYPE_NAMES[chip.value];
    case 'antes':
    case 'despues':
    case 'durante':
      if (forms && chip.text === 'hoy') return forms.today;
      if (forms && chip.text === 'ayer') return forms.yesterday;
      return chip.text;
    case 'en':
      return `#${chip.name}`;
    case 'fijado':
      if (forms) return chip.value ? forms.yes : forms.no;
      return chip.value ? 'sí' : 'no';
  }
}

/** A chip as it would be written (`de:ana`): for the history and for comparing. */
function chipAsText(chip: SearchChip, forms: LanguageForms | null): string {
  const key = (forms?.key ?? CANONICAL_KEY)[chip.type];
  const value = chipValue(chip, forms).replace(/^#/u, '');
  return `${key}:${/\s/u.test(value) ? `"${value}"` : value}`;
}

/**
 * The chip written back into the field, to correct it (a click on it): as it would be written
 * in the active language. Dates that aren't `hoy` or `ayer` come back as `2026-10-31` (or
 * `2026-10` if it was a month), which is what's understood when reading them.
 */
export function chipToEdit(chip: SearchChip, forms: LanguageForms): string {
  if (
    (chip.type === 'antes' || chip.type === 'despues' || chip.type === 'durante') &&
    chip.text !== 'hoy' &&
    chip.text !== 'ayer'
  ) {
    const from = new Date(chip.from);
    const to = new Date(chip.to);
    const two = (n: number) => String(n).padStart(2, '0');
    const month = `${String(from.getFullYear())}-${two(from.getMonth() + 1)}`;
    const oneDay = to.getTime() - from.getTime() <= 25 * 60 * 60 * 1000;
    return `${forms.key[chip.type]}:${oneDay ? `${month}-${two(from.getDate())}` : month}`;
  }
  return chipAsText(chip, forms);
}

/**
 * The whole query in one line: what's seen in the history (with the language's forms) or what
 * two are compared with (without them, canonical).
 */
export function queryAsText(query: SearchQuery, forms: LanguageForms | null = null): string {
  return [...query.chips.map((chip) => chipAsText(chip, forms)), query.text.trim()]
    .filter((part) => part !== '')
    .join(' ');
}

export function isEmptyQuery(query: SearchQuery): boolean {
  return query.chips.length === 0 && parseSearchQuery(query.text).terms.length === 0;
}

/** The searched words and phrases: what's highlighted in the results. */
export function searchTermsOf(query: SearchQuery): readonly SearchTerm[] {
  return parseSearchQuery(query.text).terms;
}

/**
 * What travels to the API (`searchMessagesSchema`). Several dates keep the narrowest; several
 * authors or channels are "any of them", as in Discord.
 */
export function searchParamsOf(
  query: SearchQuery,
  sort: SearchSort,
  hideBlocked: boolean,
): URLSearchParams {
  const params = new URLSearchParams({ limit: String(SEARCH_PAGE_SIZE), sort });
  const text = query.text.trim();
  if (text !== '') params.set('content', text);

  const ids = (type: 'de' | 'menciona' | 'en') =>
    query.chips.flatMap((chip) => (chip.type === type ? [chip.id] : []));
  const authors = ids('de');
  const mentioned = ids('menciona');
  const channels = ids('en');
  if (authors.length > 0) params.set('authorId', authors.join(','));
  if (mentioned.length > 0) params.set('mentionId', mentioned.join(','));
  if (channels.length > 0) params.set('channelId', channels.join(','));

  const has = [
    ...new Set(query.chips.flatMap((chip) => (chip.type === 'tiene' ? [chip.value] : []))),
  ];
  if (has.length > 0) params.set('has', has.join(','));

  const pinned = query.chips.find((chip) => chip.type === 'fijado');
  if (pinned) params.set('pinned', String(pinned.value));

  let minDate: number | null = null;
  let maxDate: number | null = null;
  for (const chip of query.chips) {
    if (chip.type !== 'antes' && chip.type !== 'despues' && chip.type !== 'durante') continue;
    const start = Date.parse(chip.from);
    const end = Date.parse(chip.to);
    // "Before a day" is before it starts; "after", once it has ended.
    const min = chip.type === 'antes' ? null : chip.type === 'despues' ? end : start;
    const max = chip.type === 'despues' ? null : chip.type === 'antes' ? start : end;
    if (min !== null) minDate = minDate === null ? min : Math.max(minDate, min);
    if (max !== null) maxDate = maxDate === null ? max : Math.min(maxDate, max);
  }
  if (minDate !== null) params.set('minDate', new Date(minDate).toISOString());
  if (maxDate !== null) params.set('maxDate', new Date(maxDate).toISOString());

  if (hideBlocked) params.set('excludeBlocked', 'true');
  return params;
}

// --- The state of each search ---

interface PlaceSearch {
  /** The results panel takes the right column. */
  readonly open: boolean;
  /** The last thing that was searched (what the panel shows). */
  readonly submitted: SearchQuery | null;
  /** Goes up with each search: repeating the same one asks again. */
  readonly round: number;
  readonly sort: SearchSort;
}

interface SearchState {
  readonly byPlace: Readonly<Record<string, PlaceSearch>>;
  readonly history: readonly SearchQuery[];
  readonly hideBlocked: boolean;
}

const NO_SEARCH: PlaceSearch = { open: false, submitted: null, round: 0, sort: 'recent' };

/** What's remembered: ten searches, at most. */
const HISTORY_LIMIT = 10;
const historyKey = (userId: string) => `klang:search-history:${userId}`;
const HIDE_BLOCKED_KEY = 'klang:search:hide-blocked';

/**
 * The browser's storage may not be there (a private window, blocked data): then there's no
 * history and that's it, never an error.
 */
function read<T>(key: string, fallback: T): T {
  try {
    const raw = readItem(localStorage, key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Without storage, the preference lasts as long as the tab.
  }
}

export const useSearch = create<SearchState>(() => ({
  byPlace: {},
  history: [],
  hideBlocked: read(HIDE_BLOCKED_KEY, true),
}));

function change(place: string, update: Partial<PlaceSearch>): void {
  useSearch.setState((state) => ({
    byPlace: {
      ...state.byPlace,
      [place]: { ...(state.byPlace[place] ?? NO_SEARCH), ...update },
    },
  }));
}

/** The search of a place (a server, a DM or a group: its guild). */
export function usePlaceSearch(place: string): PlaceSearch {
  return useSearch((state) => state.byPlace[place] ?? NO_SEARCH);
}

/** The history belongs to each person: it's read when signing in with their id. */
export function loadSearchHistory(userId: string): void {
  const stored = read<unknown>(historyKey(userId), []);
  // Only what has the shape: a search a browser kept from 0.0.19 (`texto`, `fichas`) is left out.
  const valid = (Array.isArray(stored) ? (stored as unknown[]) : []).filter(
    (entry): entry is SearchQuery =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { text?: unknown }).text === 'string' &&
      Array.isArray((entry as { chips?: unknown }).chips) &&
      (entry as { chips: unknown[] }).chips.every(
        (chip) =>
          typeof chip === 'object' &&
          chip !== null &&
          typeof (chip as { type?: unknown }).type === 'string',
      ),
  );
  useSearch.setState({ history: valid });
}

export function submitSearch(place: string, query: SearchQuery, userId: string | null): void {
  const current = useSearch.getState().byPlace[place] ?? NO_SEARCH;
  change(place, { open: true, submitted: query, round: current.round + 1 });
  if (userId === null) return;

  const text = normalizeSearchText(queryAsText(query));
  const history = [
    query,
    ...useSearch
      .getState()
      .history.filter((previous) => normalizeSearchText(queryAsText(previous)) !== text),
  ].slice(0, HISTORY_LIMIT);
  useSearch.setState({ history });
  write(historyKey(userId), history);
}

export function clearSearchHistory(userId: string | null): void {
  useSearch.setState({ history: [] });
  if (userId !== null) write(historyKey(userId), []);
}

/** Close the search (the panel's X): it ends, and the field is emptied. */
export function closeSearch(place: string): void {
  change(place, { open: false, submitted: null });
}

/**
 * Hide the results without ending the search: when jumping to a message in a narrow window,
 * where the panel would cover the conversation. The field keeps what was searched and
 * focusing it shows them again.
 */
export function hideSearchResults(place: string): void {
  change(place, { open: false });
}

export function openSearch(place: string): void {
  const current = useSearch.getState().byPlace[place];
  if (current?.submitted) change(place, { open: true });
}

export function setSearchSort(place: string, sort: SearchSort): void {
  change(place, { sort });
}

export function setHideBlocked(hide: boolean): void {
  useSearch.setState({ hideBlocked: hide });
  write(HIDE_BLOCKED_KEY, hide);
}

// --- The results ---

function resultsQueryOptions(
  guildId: string,
  query: SearchQuery | null,
  sort: SearchSort,
  hideBlocked: boolean,
  round: number,
) {
  const params = query === null ? null : searchParamsOf(query, sort, hideBlocked);
  return infiniteQueryOptions({
    queryKey: ['search', guildId, params?.toString() ?? '', round],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = new URLSearchParams(params ?? undefined);
      if (pageParam !== null) page.set('cursor', pageParam);
      const result = await api.get<SearchResult>(
        `/api/v1/guilds/${guildId}/messages/search?${page.toString()}`,
      );
      // The threads of the results (docs/02, threads): the list says in which one each is.
      useGatewayStore.getState().rememberThreads(result.threads ?? []);
      return result;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // It's a snapshot of the moment it was searched, as in Discord: new things show when
    // searching again (Enter once more), not in the middle of the list being read.
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: false,
  });
}

export function useSearchResults(guildId: string) {
  const search = usePlaceSearch(guildId);
  const hideBlocked = useSearch((state) => state.hideBlocked);
  return useInfiniteQuery({
    ...resultsQueryOptions(guildId, search.submitted, search.sort, hideBlocked, search.round),
    enabled: search.submitted !== null && !isEmptyQuery(search.submitted),
  });
}

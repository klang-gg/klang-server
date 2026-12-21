/**
 * Message search on the client (docs/00, docs/02, search). Shared by the web and the phone
 * (docs/19): what's typed, how it becomes chips, what travels to the API, the state of each
 * search and its results. Each app paints it its own way (the web, a field with a dropdown in
 * the header and a column of results; the phone, a screen of its own).
 *
 * What's typed in the search box is split with the same parser the API uses
 * (`parseSearchQuery`, @klang/shared); the filters become already-resolved chips —who `ana`
 * is, what day `hoy` is here— and what travels to the API is ids and dates.
 *
 * The state of each search (whether it's open, what was searched, the order) lives here and
 * not in a component: when jumping to a result in another channel the conversation mounts
 * again, and the search has to stay where it was.
 *
 * Languages: the filter keys (`de:`, `tiene:`…) and their values (`imagen`, `sí`, `hoy`) are
 * written in Spanish **or** in the active language (`languageFormsFrom`, from the `search`
 * texts). What's stored —the chips, the history— and what travels to the API is always the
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
  searchDateRange,
  textWithoutFilters,
  type FilterKeyAliases,
  type FilterKey,
  type GuildMember,
  type Message,
  type SearchDateRange,
  type SearchSort,
  type SearchResult,
  type SearchTerm,
  type ContentType,
  type TypedFilter,
} from '@klang/shared';
import { infiniteQueryOptions, useInfiniteQuery } from '@tanstack/react-query';
import { create } from 'zustand';

import { ApiRequestError, api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { deviceStorage, readItem } from './platform.js';
import { startsFilterKey } from './search-keyboard.js';

/** The dates written with words: stored like this (in Spanish) and painted translated. */
export type RelativeDate = 'hoy' | 'ayer';

/**
 * An already-resolved filter, as it's painted in its chip and as it travels to the API. It's
 * also stored in the search history (the device's storage): its fields are stored data.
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

/** A search. Stored in the history: its fields are stored data. */
export interface SearchQuery {
  readonly text: string;
  readonly chips: readonly SearchChip[];
}

/** Where a search runs: a server searches all of it; a DM or a group, that conversation. */
export type SearchPlaceKind = 'dm' | 'group' | 'server';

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
 * How the filters are written in the active language, taken from the `search` texts: what the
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

/** The `search` texts the forms are read from (each app reads them with its own `t`). */
export type SearchFormKey =
  | `tokens.${(typeof FILTER_I18N_KEY)[FilterKey]}`
  | `content.${ContentType}`
  | `values.${'yes' | 'no' | 'today' | 'yesterday'}`;

/** The forms of a language, from its `search` texts. Cheap, but rebuild it only when it changes. */
export function languageFormsFrom(text: (key: SearchFormKey) => string): LanguageForms {
  const keys = Object.fromEntries(
    FILTER_KEYS.map((filter) => [filter, text(`tokens.${FILTER_I18N_KEY[filter]}`)]),
  ) as Record<FilterKey, string>;
  const content = Object.fromEntries(
    CONTENT_TYPES.map((type) => [type, text(`content.${type}`)]),
  ) as Record<ContentType, string>;
  return {
    key: keys,
    alias: filterKeyAliases(keys),
    content,
    yes: text('values.yes'),
    no: text('values.no'),
    today: text('values.today'),
    yesterday: text('values.yesterday'),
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
 * which language they were made in). They aren't shown: what's seen comes from the forms.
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

/** A period of a day at most (25 hours, for the days the clock changes), not a month. */
export function isOneDay(from: Date, to: Date): boolean {
  return to.getTime() - from.getTime() <= 25 * 60 * 60 * 1000;
}

/**
 * How a typed date is painted in its chip: "October 1, 2026", or "October 2026" if it's a whole
 * month (`Intl.DateTimeFormat` options, for each app's formatter).
 */
export function readableDateOptions(from: Date, to: Date): Intl.DateTimeFormatOptions {
  return isOneDay(from, to)
    ? { day: 'numeric', month: 'long', year: 'numeric' }
    : { month: 'long', year: 'numeric' };
}

/**
 * The chip written back into the field, to correct it (a click or a tap on it): as it would be
 * written in the active language. Dates that aren't `hoy` or `ayer` come back as `2026-10-31`
 * (or `2026-10` if it was a month), which is what's understood when reading them.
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
    return `${forms.key[chip.type]}:${isOneDay(from, to) ? `${month}-${two(from.getDate())}` : month}`;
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

// --- Typing a search ---

/** Someone who can be put in `de:` or in `menciona:`. */
export interface SearchableUser {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly avatarUrl: string | null;
  readonly accentColor: number | null;
}

/** A channel for `en:` (only in servers). */
export interface SearchableChannel {
  readonly id: string;
  readonly name: string;
}

/** The filter being typed where the cursor is, if there is one. */
export function filterInProgress(
  text: string,
  cursor: number,
  alias: FilterKeyAliases,
): TypedFilter | null {
  return (
    parseSearchQuery(text, alias).filters.find(
      (filter) => filter.start < cursor && cursor <= filter.end,
    ) ?? null
  );
}

/** The loose word (without `:`) that ends at the cursor: to suggest keys. */
export function wordInProgress(text: string, cursor: number): { from: number; word: string } {
  const before = text.slice(0, cursor);
  const from = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\n')) + 1;
  return { from, word: before.slice(from) };
}

/** The text once a typed filter has become its chip: without it, and without double spaces. */
export function textWithoutFilter(text: string, filter: TypedFilter): string {
  return `${text.slice(0, filter.start)}${text.slice(filter.end)}`
    .replace(/\s{2,}/gu, ' ')
    .replace(/^\s+/u, '');
}

/** The filters offered first; the rest, under "More filters". */
export const MAIN_FILTERS = ['de', 'tiene', 'menciona'] as const satisfies readonly FilterKey[];
/** Under "More filters": `en:` only where there are channels (a server). */
export function moreFilters(withChannels: boolean): readonly FilterKey[] {
  return ['antes', 'despues', 'durante', ...(withChannels ? (['en'] as const) : []), 'fijado'];
}

/**
 * The filters a half-typed word (`me`, `ti`) starts, in the language's form or the Spanish one:
 * each offered, and the ones it already names from three letters (`fro`, `tie`) `completes`, so
 * Enter or Tab (the phone's search key) complete them instead of searching the word.
 */
export function filtersStartedBy(
  word: string,
  forms: LanguageForms,
  withChannels: boolean,
): { readonly key: FilterKey; readonly completes: boolean }[] {
  const typed = normalizeSearchText(word);
  return [...MAIN_FILTERS, ...moreFilters(withChannels)]
    .filter((key) => normalizeSearchText(forms.key[key]).startsWith(typed) || key.startsWith(typed))
    .map((key) => ({ key, completes: startsFilterKey(word, [forms.key[key], key]) }));
}

/** The content types whose name (in this language) starts with what's typed after `tiene:`. */
export function contentTypesStartingWith(
  forms: LanguageForms,
  value: string,
): readonly ContentType[] {
  const typed = normalizeSearchText(value);
  return CONTENT_TYPES.filter((type) => normalizeSearchText(forms.content[type]).startsWith(typed));
}

/** The channels whose name starts with what's typed after `en:` (eight at most). */
export function channelsStartingWith(
  channels: readonly SearchableChannel[],
  value: string,
): readonly SearchableChannel[] {
  const typed = normalizeSearchText(value);
  return channels
    .filter((channel) => normalizeSearchText(channel.name).startsWith(typed))
    .slice(0, 8);
}

/** A date offered for `antes:`, `después:` or `durante:`. */
export interface DateSuggestion {
  /** As it's shown (in this language, or the readable date). */
  readonly written: string;
  /** As it's stored in the chip: `hoy`, `ayer` or the readable date. */
  readonly stored: string;
  readonly range: SearchDateRange;
}

/**
 * The dates offered for what's typed after a date filter: a date it already is ("2026-12" →
 * "December 2026", first) and `hoy` and `ayer` (in this language or in Spanish) if they start
 * with it.
 */
export function dateSuggestions(
  forms: LanguageForms,
  value: string,
  readableDate: (from: Date, to: Date) => string,
): DateSuggestion[] {
  const typed = normalizeSearchText(value);
  const dates: DateSuggestion[] = (
    [
      ['hoy', forms.today],
      ['ayer', forms.yesterday],
    ] as const
  )
    .filter(
      ([canonical, name]) =>
        normalizeSearchText(name).startsWith(typed) || canonical.startsWith(typed),
    )
    .flatMap(([canonical, name]) => {
      const range = searchDateRange(canonical);
      return range ? [{ written: name, stored: canonical, range }] : [];
    });
  const range = relativeDateIn(forms, value) === null ? searchDateRange(value) : null;
  if (range) {
    const readable = readableDate(range.from, range.to);
    dates.unshift({ written: readable, stored: readable, range });
  }
  return dates;
}

/** The chip of a picked date. */
export function dateChip(
  type: 'antes' | 'despues' | 'durante',
  date: Pick<DateSuggestion, 'stored' | 'range'>,
): SearchChip {
  return {
    type,
    text: date.stored,
    from: date.range.from.toISOString(),
    to: date.range.to.toISOString(),
  };
}

/** What a typed filter that can't become a chip gets: which sentence to say, about what. */
export interface SearchFilterError {
  readonly error: 'content' | 'date' | 'pinned' | 'channel' | 'person';
  /** What was typed after the key. */
  readonly value: string;
}

/** What a typed filter is resolved with: each app's, for its place. */
export interface ResolveContext {
  readonly forms: LanguageForms;
  /** The channels for `en:`; null in a DM or a group. */
  readonly channels: readonly SearchableChannel[] | null;
  /** Who can be put in `de:` and `menciona:` (in a server, also asked to the gateway). */
  readonly searchUsers: (query: string) => Promise<readonly SearchableUser[]>;
  /** How a typed date is painted in its chip (`readableDateOptions`, in the reader's language). */
  readonly readableDate: (from: Date, to: Date) => string;
}

/** What was typed by hand and not picked (`tiene:fotos` and Enter), turned into a chip. */
export async function resolveFilter(
  filter: TypedFilter,
  context: ResolveContext,
): Promise<SearchChip | SearchFilterError> {
  const { forms } = context;
  const value = filter.value.trim();
  switch (filter.key) {
    case 'tiene': {
      const content = contentTypeIn(forms, value);
      return content ? { type: 'tiene', value: content } : { error: 'content', value };
    }
    case 'antes':
    case 'despues':
    case 'durante': {
      // `hoy` and `ayer` are stored in their canonical form and translated on render.
      const relative = relativeDateIn(forms, value);
      const range = searchDateRange(relative ?? value);
      return range
        ? dateChip(filter.key, {
            stored: relative ?? context.readableDate(range.from, range.to),
            range,
          })
        : { error: 'date', value };
    }
    case 'fijado': {
      const pinned = pinnedIn(forms, value);
      return pinned === null ? { error: 'pinned', value } : { type: 'fijado', value: pinned };
    }
    case 'en': {
      const channel = context.channels?.find(
        (candidate) =>
          normalizeSearchText(candidate.name) === normalizeSearchText(value.replace(/^#/u, '')),
      );
      return channel
        ? { type: 'en', id: channel.id, name: channel.name }
        : { error: 'channel', value };
    }
    case 'de':
    case 'menciona': {
      const wanted = normalizeSearchText(value.replace(/^@/u, ''));
      const found = await context.searchUsers(value.replace(/^@/u, ''));
      const user =
        found.find(
          (candidate) =>
            normalizeSearchText(candidate.username) === wanted ||
            normalizeSearchText(candidate.name) === wanted,
        ) ?? (found.length === 1 ? found[0] : undefined);
      return user ? userChip(filter.key, user) : { error: 'person', value };
    }
  }
}

/** The chip of a picked person. */
export function userChip(type: 'de' | 'menciona', user: SearchableUser): SearchChip {
  return {
    type,
    id: user.id,
    name: user.name,
    avatarUrl: user.avatarUrl,
    accentColor: user.accentColor,
  };
}

/**
 * The whole field resolved (Enter, or the phone's search key): each typed filter becomes its
 * chip, after the ones already there, and the rest is the text. The first that can't, stops it.
 */
export async function resolveTypedSearch(
  text: string,
  chips: readonly SearchChip[],
  context: ResolveContext,
): Promise<{ readonly query: SearchQuery } | SearchFilterError> {
  const { filters } = parseSearchQuery(text, context.forms.alias);
  const added: SearchChip[] = [];
  for (const filter of filters) {
    if (filter.value.trim() === '') continue;
    const result = await resolveFilter(filter, context);
    if ('error' in result) return result;
    added.push(result);
  }
  return { query: { text: textWithoutFilters(text, filters), chips: [...chips, ...added] } };
}

/** Whether a name starts with what's typed for `de:` or `menciona:` (without the `@`). */
function startsWithTyped(query: string): (name: string | null | undefined) => boolean {
  const typed = normalizeSearchText(query.replace(/^@/u, ''));
  return (name) =>
    name !== null && name !== undefined && normalizeSearchText(name).startsWith(typed);
}

/** In a DM or a group, who's inside (you too) for `de:` and `menciona:`. */
export function searchablePeople(
  people: readonly {
    readonly id: string;
    readonly displayName: string;
    readonly username: string;
    readonly avatarUrl: string | null;
    readonly accentColor: number | null;
  }[],
  query: string,
): SearchableUser[] {
  const matches = startsWithTyped(query);
  return people
    .filter((person) => matches(person.displayName) || matches(person.username))
    .map((person) => ({
      id: person.id,
      name: person.displayName,
      username: person.username,
      avatarUrl: person.avatarUrl,
      accentColor: person.accentColor,
    }));
}

/**
 * In a server, the members for `de:` and `menciona:`: the loaded ones and what the gateway found
 * (`searchMembers`), each once, by nickname, name or username; eight at most.
 */
export function searchableMembers(members: Iterable<GuildMember>, query: string): SearchableUser[] {
  const matches = startsWithTyped(query);
  const byId = new Map([...members].map((member) => [member.user.id, member]));
  return [...byId.values()]
    .filter(
      (member) =>
        matches(member.nickname) ||
        matches(member.user.displayName) ||
        matches(member.user.username),
    )
    .slice(0, 8)
    .map((member) => ({
      id: member.user.id,
      name: member.nickname ?? member.user.displayName,
      username: member.user.username,
      avatarUrl: member.user.avatarUrl,
      accentColor: member.user.accentColor,
    }));
}

// --- The results, as they're shown ---

/** A row of the results: a channel's heading (in servers) or a message. */
export type SearchResultRow =
  | { readonly kind: 'channel'; readonly key: string; readonly channelId: string }
  | { readonly kind: 'message'; readonly key: string; readonly message: Message };

/** The messages, with a heading every time the channel changes (only in servers). */
export function searchResultRows(
  pages: readonly SearchResult[],
  kind: SearchPlaceKind,
): SearchResultRow[] {
  const rows: SearchResultRow[] = [];
  let previous: string | null = null;
  for (const message of pages.flatMap((page) => page.messages)) {
    if (kind === 'server' && message.channelId !== previous) {
      rows.push({
        kind: 'channel',
        key: `channel-${message.channelId}-${message.id}`,
        channelId: message.channelId,
      });
    }
    previous = message.channelId;
    rows.push({ kind: 'message', key: message.id, message });
  }
  return rows;
}

/** How many there are, to say it: still searching, more than the counted ones, none, or N. */
export type SearchResultCount =
  | { readonly kind: 'searching' }
  | { readonly kind: 'moreThan'; readonly count: number }
  | { readonly kind: 'none' }
  | { readonly kind: 'total'; readonly count: number };

export function searchResultCount(
  total: number | null | undefined,
  capped: boolean,
): SearchResultCount {
  if (total === null || total === undefined) return { kind: 'searching' };
  if (capped) return { kind: 'moreThan', count: total };
  if (total === 0) return { kind: 'none' };
  return { kind: 'total', count: total };
}

/** Why a search failed: too many in a row (429), what the API said, or no connection. */
export type SearchFailure =
  | { readonly kind: 'tooMany' }
  | { readonly kind: 'api'; readonly message: string }
  | { readonly kind: 'offline' };

export function searchFailure(error: unknown): SearchFailure {
  if (error instanceof ApiRequestError && error.status === 429) return { kind: 'tooMany' };
  if (error instanceof ApiRequestError) return { kind: 'api', message: error.message };
  return { kind: 'offline' };
}

/**
 * The filters that are added and removed with one click or tap, without typing them. Their
 * name, in `search:results.quick.<key>`.
 */
export const QUICK_FILTERS: readonly {
  // i18n key suffixes.
  readonly key: 'pinned' | 'link' | 'image' | 'video' | 'file' | 'embed';
  readonly token: SearchChip;
}[] = [
  { key: 'pinned', token: { type: 'fijado', value: true } },
  { key: 'link', token: { type: 'tiene', value: 'link' } },
  { key: 'image', token: { type: 'tiene', value: 'image' } },
  { key: 'video', token: { type: 'tiene', value: 'video' } },
  { key: 'file', token: { type: 'tiene', value: 'file' } },
  { key: 'embed', token: { type: 'tiene', value: 'embed' } },
];

/** The same quick filter (`fijado` or `tiene`, with the same value). */
export function sameQuickFilter(a: SearchChip, b: SearchChip): boolean {
  return (
    a.type === b.type &&
    (a.type === 'fijado' || a.type === 'tiene') &&
    'value' in b &&
    a.value === b.value
  );
}

export function hasQuickFilter(query: SearchQuery | null, quick: SearchChip): boolean {
  return query?.chips.some((token) => sameQuickFilter(token, quick)) ?? false;
}

/** The search with a quick filter added or, if it had it, removed. "Pinned" is a single one. */
export function toggleQuickFilter(query: SearchQuery, quick: SearchChip): SearchQuery {
  const applied = hasQuickFilter(query, quick);
  return {
    text: query.text,
    chips: applied
      ? query.chips.filter((token) => !sameQuickFilter(token, quick))
      : // "Pinned" is a single one: the new one replaces whatever was there.
        [
          ...query.chips.filter((token) => !(quick.type === 'fijado' && token.type === 'fijado')),
          quick,
        ],
  };
}

// --- The state of each search ---

export interface PlaceSearch {
  /** The results are showing (the web's right column). */
  readonly open: boolean;
  /** The last thing that was searched (what the results show). */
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
 * The device's storage may not be there (a private window, blocked data, no configuration
 * yet): then there's no history and that's it, never an error.
 */
function read<T>(key: string, fallback: T): T {
  try {
    const raw = readItem(deviceStorage(), key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function write(key: string, value: unknown): void {
  try {
    deviceStorage()?.setItem(key, JSON.stringify(value));
  } catch {
    // Without storage, the preference lasts as long as the app (or the tab).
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

/** The search of a place, now (outside React). */
export function placeSearch(place: string): PlaceSearch {
  return useSearch.getState().byPlace[place] ?? NO_SEARCH;
}

/**
 * The history belongs to each person: it's read when signing in with their id. The "hide
 * blocked" preference is read again too (the storage may not have been ready on loading).
 */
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
  useSearch.setState({ history: valid, hideBlocked: read(HIDE_BLOCKED_KEY, true) });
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

/** Close the search (the web panel's X, leaving the phone's screen): it ends, the field empties. */
export function closeSearch(place: string): void {
  change(place, { open: false, submitted: null });
}

/**
 * Hide the results without ending the search: when jumping to a message where they'd cover the
 * conversation. The field keeps what was searched and focusing it shows them again.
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

/** A page's address: the search's parameters and, after the first, its cursor. */
export function searchPagePath(
  guildId: string,
  params: URLSearchParams | null,
  cursor: string | null,
): string {
  const text = params?.toString() ?? '';
  const withCursor =
    cursor === null ? text : `${text}${text === '' ? '' : '&'}cursor=${encodeURIComponent(cursor)}`;
  return `/api/v1/guilds/${guildId}/messages/search?${withCursor}`;
}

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
      const result = await api.get<SearchResult>(searchPagePath(guildId, params, pageParam));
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

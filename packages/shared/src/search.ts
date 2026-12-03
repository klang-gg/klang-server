/**
 * Message search (docs/00, docs/02, search): the parser of what's typed in the search
 * box and what travels to the API.
 *
 * Pure and shared. The client uses it to turn `de:ana` into a chip while typing and to
 * highlight what was found; the API, to take out of the text the words and phrases it
 * builds the Postgres query with. If each split the text its own way, what's highlighted
 * wouldn't be what was found.
 */
import { z } from 'zod';

import { messageSchema } from './message.js';
import { threadSchema } from './threads.js';
import { snowflakeSchema } from './user.js';

// --- What's typed ---

/** The filters that can be typed as `key:value`. */
export const FILTER_KEYS = [
  'de',
  'menciona',
  'tiene',
  'antes',
  'despues',
  'durante',
  'en',
  'fijado',
] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

/**
 * How each key can be written. Without accents or upper case: it's compared already
 * normalised, so `Después:` and `despues:` are the same.
 */
const KEY_ALIASES: Readonly<Record<string, FilterKey>> = {
  de: 'de',
  menciona: 'menciona',
  menciones: 'menciona',
  mencion: 'menciona',
  tiene: 'tiene',
  antes: 'antes',
  despues: 'despues',
  durante: 'durante',
  en: 'en',
  fijado: 'fijado',
  fijados: 'fijado',
};

/**
 * Other ways of writing the keys, besides the ones above: those of the searcher's language
 * (`from:` in English, `von:` in German), which the client passes. This map's keys come
 * already normalised (`filterKeyAliases`).
 *
 * The ones above, in Spanish, always work and win if they clash with one of these: they're
 * the canonical ones, the ones the history stores, and the ones the API splits the text
 * with again. The client removes the filters from the text before sending it, so only
 * words and phrases reach the API, whatever language the searcher types in.
 */
export type FilterKeyAliases = Readonly<Record<string, FilterKey>>;

/** A language's forms (`{ de: 'from', despues: 'after' }`), ready for `parseSearchQuery`. */
export function filterKeyAliases(
  forms: Readonly<Partial<Record<FilterKey, string | readonly string[]>>>,
): FilterKeyAliases {
  const alias: Record<string, FilterKey> = {};
  for (const key of FILTER_KEYS) {
    const form = forms[key];
    for (const written of typeof form === 'string' ? [form] : (form ?? [])) {
      const normal = normalizeSearchText(written.trim());
      // No colons or spaces: otherwise it could never be typed as `key:value`.
      if (normal !== '' && !/[\s:"]/u.test(normal)) alias[normal] = key;
    }
  }
  return alias;
}

/** A loose word or a phrase in quotes. */
export interface SearchTerm {
  readonly kind: 'word' | 'phrase';
  readonly value: string;
}

/** A `key:value` as written, with where it is (to replace it with its chip). */
export interface TypedFilter {
  readonly key: FilterKey;
  /** What comes after the colon, without quotes. Empty if it hasn't been typed yet. */
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

export interface ParsedQuery {
  readonly terms: readonly SearchTerm[];
  readonly filters: readonly TypedFilter[];
}

/** More words don't refine anything and lengthen the query: the extra ones are ignored. */
export const MAX_SEARCH_TERMS = 10;
/** A longer word isn't a word: it's cut (and it keeps searching by its start). */
const MAX_TERM_LENGTH = 64;

/** Without accents or upper case, as `unaccent` + `simple` leave it in Postgres. */
export function normalizeSearchText(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      // The typographic and the straight apostrophe count the same ("aujourd’hui" is typed with ').
      .replaceAll('’', "'")
      .toLowerCase()
  );
}

/** What has neither a letter nor a number can't be searched (`¿?`, `...`). */
function searchable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Splits what's typed into words, phrases and filters.
 *
 * - What goes between quotes is a phrase; if the closing one is missing, until the end.
 * - `key:value` with a known key is a filter (the value can go between quotes). With a
 *   key that doesn't exist (`hora:12`) it's one more word.
 * - The rest, separated by spaces, are words.
 *
 * `alias`, the keys of the searcher's language (`FilterKeyAliases`), besides the Spanish
 * ones, which always work.
 */
export function parseSearchQuery(input: string, alias: FilterKeyAliases = {}): ParsedQuery {
  // Full-width colons (「：」, the ones the Japanese keyboard types) count as `:`.
  // It's one character for another, so the positions in the text don't change.
  const text = input.replaceAll('：', ':');
  const terms: SearchTerm[] = [];
  const filters: TypedFilter[] = [];
  let i = 0;

  const readUntilSpace = (from: number): number => {
    let end = from;
    while (end < text.length && !/\s/u.test(text[end] ?? '')) end++;
    return end;
  };
  const readQuoted = (from: number): { value: string; end: number } => {
    const closing = text.indexOf('"', from + 1);
    const end = closing === -1 ? text.length : closing + 1;
    return { value: text.slice(from + 1, closing === -1 ? text.length : closing), end };
  };

  while (i < text.length) {
    if (/\s/u.test(text[i] ?? '')) {
      i++;
      continue;
    }

    if (text[i] === '"') {
      const { value, end } = readQuoted(i);
      const cleaned = value.trim().replace(/\s+/gu, ' ');
      if (searchable(cleaned)) terms.push({ kind: 'phrase', value: cleaned });
      i = end;
      continue;
    }

    const wordEnd = readUntilSpace(i);
    const word = text.slice(i, wordEnd);
    const colon = word.indexOf(':');
    const written = colon > 0 ? normalizeSearchText(word.slice(0, colon)) : '';
    const key =
      colon > 0
        ? (KEY_ALIASES[written] ?? (Object.hasOwn(alias, written) ? alias[written] : undefined))
        : undefined;

    if (key !== undefined) {
      const valueStart = i + colon + 1;
      if (text[valueStart] === '"') {
        const { value, end } = readQuoted(valueStart);
        filters.push({ key, value: value.trim(), start: i, end });
        i = end;
      } else {
        filters.push({
          key,
          value: text.slice(valueStart, wordEnd),
          start: i,
          end: wordEnd,
        });
        i = wordEnd;
      }
      continue;
    }

    if (searchable(word)) terms.push({ kind: 'word', value: word });
    i = wordEnd;
  }

  return {
    terms: terms.slice(0, MAX_SEARCH_TERMS).map((term): SearchTerm => ({
      ...term,
      value: term.value.slice(0, MAX_TERM_LENGTH),
    })),
    filters,
  };
}

/** The text without the typed filters: what's really searched for. */
export function textWithoutFilters(text: string, filters: readonly TypedFilter[]): string {
  let result = '';
  let from = 0;
  for (const filter of [...filters].sort((a, b) => a.start - b.start)) {
    result += text.slice(from, filter.start);
    from = filter.end;
  }
  return (result + text.slice(from)).replace(/\s+/gu, ' ').trim();
}

// --- Postgres ---

/**
 * The shorter words search whole: `de:*` would walk half the dictionary and find anything.
 * From three letters on, by their start (`canc` finds `canción`), which is what someone
 * searching in a chat expects.
 */
const MIN_PREFIX_LENGTH = 3;

/** A `tsquery` literal between single quotes: inside, no operator works. */
function literal(value: string): string {
  return `'${value.replace(/\\/gu, '\\\\').replace(/'/gu, "''")}'`;
}

/**
 * The `to_tsquery` query for some terms, or null if there's nothing to search.
 *
 * Each term goes between single quotes and escaped: what people type never reaches
 * Postgres as operators (`&`, `|`, `!`, `<->`), only as text its parser splits into words
 * with the same configuration as the index. All the words have to be there (AND); a phrase
 * is its words in a row (`<->`).
 */
export function textSearchQuery(terms: readonly SearchTerm[]): string | null {
  const parts = terms.flatMap((term) => {
    if (term.kind === 'phrase') {
      const words = term.value.split(' ').filter(searchable);
      if (words.length === 0) return [];
      return words.length === 1
        ? [literal(words[0] ?? '')]
        : [`(${words.map(literal).join(' <-> ')})`];
    }
    const withPrefix =
      normalizeSearchText(term.value).replace(/[^\p{L}\p{N}]/gu, '').length >= MIN_PREFIX_LENGTH;
    return [`${literal(term.value)}${withPrefix ? ':*' : ''}`];
  });
  return parts.length === 0 ? null : parts.join(' & ');
}

// --- Highlighting ---

export interface HighlightPiece {
  readonly text: string;
  readonly highlighted: boolean;
}

/**
 * Splits a text into pieces, with what matches the search highlighted. The same as what
 * Postgres finds: each word by its start (if it has three letters or more), without accents
 * or upper case, and a phrase's words, whole.
 */
export function highlightPieces(text: string, terms: readonly SearchTerm[]): HighlightPiece[] {
  const prefixes: string[] = [];
  const whole = new Set<string>();
  for (const term of terms) {
    for (const part of normalizeSearchText(term.value).match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (term.kind === 'word' && part.length >= MIN_PREFIX_LENGTH) prefixes.push(part);
      else whole.add(part);
    }
  }
  if (prefixes.length === 0 && whole.size === 0) return [{ text, highlighted: false }];

  const pieces: HighlightPiece[] = [];
  let from = 0;
  const pushPiece = (fragment: string, resaltado: boolean): void => {
    if (fragment === '') return;
    const last = pieces.at(-1);
    if (last?.highlighted === resaltado) {
      pieces[pieces.length - 1] = { text: last.text + fragment, highlighted: resaltado };
    } else {
      pieces.push({ text: fragment, highlighted: resaltado });
    }
  };

  for (const word of text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    const start = word.index;
    const normal = normalizeSearchText(word[0]);
    const matches = whole.has(normal) || prefixes.some((prefix) => normal.startsWith(prefix));
    if (!matches) continue;
    pushPiece(text.slice(from, start), false);
    pushPiece(word[0], true);
    from = start + word[0].length;
  }
  pushPiece(text.slice(from), false);
  return pieces;
}

// --- Dates ---

export interface SearchDateRange {
  /** The first instant of the period (included). */
  readonly from: Date;
  /** The first instant after the period (not included). */
  readonly to: Date;
}

function makeDay(year: number, month: number, dayOfMonth: number): Date | null {
  const date = new Date(year, month - 1, dayOfMonth);
  // `new Date` accepts 31 February and turns it into March: that isn't a date.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== dayOfMonth
  ) {
    return null;
  }
  return date;
}

function nextDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

/**
 * The period a typed date names, in the searcher's local time: `hoy`, `ayer`, `2026-10-31`,
 * `31/10/2026`, `31/10` (of this year) or a whole month, `2026-10`. Null if it isn't a date.
 */
export function searchDateRange(value: string, now: Date = new Date()): SearchDateRange | null {
  const text = normalizeSearchText(value.trim());
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (text === 'hoy') return { from: today, to: nextDay(today) };
  if (text === 'ayer') {
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    return { from: yesterday, to: today };
  }

  let date: Date | null = null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/u.exec(text);
  const european = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}))?$/u.exec(text);
  const month = /^(\d{4})-(\d{1,2})$/u.exec(text);
  if (iso) date = makeDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  else if (european) {
    date = makeDay(
      Number(european[3] ?? now.getFullYear()),
      Number(european[2]),
      Number(european[1]),
    );
  } else if (month) {
    const start = makeDay(Number(month[1]), Number(month[2]), 1);
    if (!start) return null;
    return { from: start, to: new Date(start.getFullYear(), start.getMonth() + 1, 1) };
  }

  return date ? { from: date, to: nextDay(date) } : null;
}

// --- `tiene:` (has) ---

/** What a message can have, as it travels to the API. */
export const CONTENT_TYPES = ['link', 'image', 'video', 'file', 'embed'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/** What each one is called in the interface (and what's typed after `tiene:`). */
export const CONTENT_TYPE_NAMES: Readonly<Record<ContentType, string>> = {
  link: 'enlace',
  image: 'imagen',
  video: 'vídeo',
  file: 'archivo',
  embed: 'inserción',
};

const CONTENT_ALIASES: Readonly<Record<string, ContentType>> = {
  enlace: 'link',
  enlaces: 'link',
  link: 'link',
  imagen: 'image',
  imagenes: 'image',
  foto: 'image',
  fotos: 'image',
  video: 'video',
  videos: 'video',
  archivo: 'file',
  archivos: 'file',
  fichero: 'file',
  ficheros: 'file',
  adjunto: 'file',
  insercion: 'embed',
  inserciones: 'embed',
  gif: 'embed',
};

/** The content type named by what's typed after `tiene:` (`vídeos`, `fotos`…), or null. */
export function contentTypeFromText(value: string): ContentType | null {
  return CONTENT_ALIASES[normalizeSearchText(value.trim())] ?? null;
}

/** `fijado:sí` or `fijado:no`; null if it's neither. */
export function pinnedFromText(value: string): boolean | null {
  const text = normalizeSearchText(value.trim());
  if (['si', 'true', 'verdadero', 'fijado', 'fijados'].includes(text)) return true;
  if (['no', 'false', 'falso'].includes(text)) return false;
  return null;
}

// --- The API ---

export const SEARCH_SORTS = ['recent', 'oldest', 'relevance'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Results per page. Every list has a LIMIT. */
export const SEARCH_PAGE_SIZE = 25;
/** How far the total is counted: beyond this, "more than 1000 results". */
export const SEARCH_TOTAL_CAP = 1000;

/** A comma-separated list of ids, with its cap: in the URL, without repeated keys. */
function idList(max: number) {
  return z
    .string()
    .transform((text) => text.split(',').filter((id) => id !== ''))
    .pipe(z.array(snowflakeSchema).max(max))
    .optional();
}

/**
 * What the API accepts in `GET /guilds/:guildId/messages/search` (docs/09).
 *
 * The text arrives as is and `parseSearchQuery` splits it; the filters, already resolved
 * (ids and dates), because the client is the one that knows who "ana" is and what day
 * `hoy` is where the person lives.
 */
export const searchMessagesSchema = z
  .object({
    content: z.string().max(200).optional(),
    authorId: idList(5),
    mentionId: idList(5),
    /** Only in servers: in a DM or a group there's one channel. */
    channelId: idList(10),
    has: z
      .string()
      .transform((text) => text.split(',').filter((type) => type !== ''))
      .pipe(z.array(z.enum(CONTENT_TYPES)).max(CONTENT_TYPES.length))
      .optional(),
    pinned: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    /** From this instant (included). */
    minDate: z.iso.datetime({ offset: true }).optional(),
    /** Until this instant (not included). */
    maxDate: z.iso.datetime({ offset: true }).optional(),
    /** Without what the people you've blocked wrote (the search box's cog). */
    excludeBlocked: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    sort: z.enum(SEARCH_SORTS).default('recent'),
    /** The previous page's `nextCursor`. Never OFFSET. */
    cursor: z
      .string()
      .regex(/^(?:\d+(?:\.\d+)?(?:e-\d+)?:)?\d{1,20}$/u)
      .optional(),
    limit: z.coerce.number().int().min(1).max(SEARCH_PAGE_SIZE).default(SEARCH_PAGE_SIZE),
  })
  .refine(
    (query) =>
      (query.content !== undefined && parseSearchQuery(query.content).terms.length > 0) ||
      (query.authorId?.length ?? 0) > 0 ||
      (query.mentionId?.length ?? 0) > 0 ||
      (query.channelId?.length ?? 0) > 0 ||
      (query.has?.length ?? 0) > 0 ||
      query.pinned !== undefined ||
      query.minDate !== undefined ||
      query.maxDate !== undefined,
    { message: 'Type something to search for or pick a filter.' },
  );

export type SearchMessages = z.infer<typeof searchMessagesSchema>;

export const searchResultSchema = z.object({
  /** How many there are, counted up to `SEARCH_TOTAL_CAP`. Only on the first page (null on the rest). */
  total: z.number().int().min(0).nullable(),
  /** Whether there are more than the counted ones. */
  capped: z.boolean(),
  messages: z.array(messageSchema),
  nextCursor: z.string().nullable(),
  /**
   * The threads the page's messages are in (docs/02, threads: the search says in which one):
   * a message whose `channelId` is one of these was written in that thread of `parentId`.
   * Optional: an older API doesn't send it.
   */
  threads: z.array(threadSchema).optional(),
});

export type SearchResult = z.infer<typeof searchResultSchema>;

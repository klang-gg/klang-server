/**
 * The header's message search (docs/00, docs/08).
 *
 * A field with chips: what's typed like `de:ana` or picked in the dropdown becomes an already
 * resolved chip (who Ana is, which day `hoy` is), and the rest is the text being searched.
 * Focusing it opens the dropdown with the filters and the history; while a filter is being
 * typed, its suggestions.
 *
 * Keyboard (`lib/search-keyboard.ts`): Enter searches; it only picks if there's a
 * highlighted option, which is the one chosen with the arrows (without taking focus out of the
 * field) or the one that completes a half-typed filter (`fro`, `has:`, `from:an`). Tab
 * completes the highlighted one, Backspace at the start removes the last chip, a click on a
 * chip puts it back into the field to correct it, Escape closes the dropdown and then leaves
 * the field (without erasing anything), and Ctrl+F (⌘F) focuses it from the conversation.
 */
import {
  CONTENT_TYPES,
  parseSearchQuery,
  normalizeSearchText,
  searchDateRange,
  textWithoutFilters,
  type FilterKeyAliases,
  type FilterKey,
  type TypedFilter,
} from '@klang/shared';
import { Avatar, IconButton, cn } from '@klang/ui';
import { AtSign, Clock, FileText, Keyboard, UserRound, X } from '@klang/ui/icons';
import { CalendarDays, ChevronDown, Hash, ListFilter, Pin, Search, Trash2 } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { selectUser, useGatewayStore } from '../lib/gateway-store.js';
import {
  enterAction,
  tabAction,
  startsFilterKey,
  hasSomethingToSearch,
  moveSelection,
  highlightedOption,
  type SearchDropdownState,
} from '../lib/search-keyboard.js';
import {
  openSearch,
  clearSearchHistory,
  loadSearchHistory,
  queryAsText,
  isEmptyQuery,
  contentTypeIn,
  relativeDateIn,
  chipToEdit,
  pinnedIn,
  languageForms,
  submitSearch,
  useSearch,
  usePlaceSearch,
  chipValue,
  FILTER_I18N_KEY,
  type SearchQuery,
  type SearchChip,
} from '../lib/search.js';

/** Someone who can be put in `de:` or in `menciona:`. */
export interface SearchableUser {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly avatarUrl: string | null;
  readonly accentColor: number | null;
}

export interface SearchableChannel {
  readonly id: string;
  readonly name: string;
}

export interface MessageSearchProps {
  /** The guild being searched: a server, a DM or a group. */
  readonly guildId: string;
  readonly kind: 'dm' | 'group' | 'server';
  readonly placeholder: string;
  /** Who can be picked in `de:` and `menciona:` (in a server, also via the gateway). */
  readonly searchUsers: (query: string) => Promise<readonly SearchableUser[]>;
  /** The channels for `en:`. Only in servers. */
  readonly channels: readonly SearchableChannel[] | null;
}

/** A dropdown row. */
interface SuggestionOption {
  readonly key: string;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail?: string | undefined;
  readonly pick: () => void;
  /** What Tab does, if it's not the same as picking (history is copied into the field). */
  readonly complete?: (() => void) | undefined;
  /** Completes what's being typed: it's highlighted without touching the arrows. */
  readonly completes?: boolean | undefined;
}

interface SuggestionSection {
  readonly title: string;
  readonly options: readonly SuggestionOption[];
  /** What goes to the right of the title (the history's bin). */
  readonly extra?: ReactNode;
  /** A dimmed line under the options (the dates' help). */
  readonly note?: string | undefined;
}

const ICON = 'size-4 shrink-0 text-muted';

/** The filter being typed where the cursor is, if there is one. */
function filterInProgress(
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
function wordInProgress(text: string, cursor: number): { from: number; word: string } {
  const before = text.slice(0, cursor);
  const from = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\n')) + 1;
  return { from, word: before.slice(from) };
}

/** "October 1, 2026", or "October 2026" if it's a whole month. */
function readableDate(from: Date, to: Date, f: Formatter): string {
  const oneDay = to.getTime() - from.getTime() <= 25 * 60 * 60 * 1000;
  return f.date(
    from,
    oneDay
      ? { day: 'numeric', month: 'long', year: 'numeric' }
      : { month: 'long', year: 'numeric' },
  );
}

export function MessageSearch({
  guildId,
  kind,
  placeholder,
  searchUsers,
  channels,
}: MessageSearchProps) {
  const { t } = useTranslation('search');
  const f = useFormatter();
  // The keys and values as they're written in the active language (the Spanish ones always
  // work): they're only remade when the language changes, which is when `t` changes.
  const forms = useMemo(() => languageForms(t), [t]);
  const me = useGatewayStore(selectUser);
  const search = usePlaceSearch(guildId);
  const history = useSearch((state) => state.history);

  // What's shown in the field. If the search is open (it jumped to another channel and the
  // header mounted again), it starts from what was searched.
  const [text, setText] = useState(() => search.submitted?.text ?? '');
  const [chips, setChips] = useState<readonly SearchChip[]>(() => search.submitted?.chips ?? []);
  const [cursor, setCursor] = useState(0);
  const [open, setOpen] = useState(false);
  const [moreFilters, setMoreFilters] = useState(false);
  /** The option chosen with the arrows; null while they're untouched. */
  const [chosen, setChosen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** On mobile the field is a magnifying glass that, when pressed, takes the header. */
  const [expandedOnMobile, setExpandedOnMobile] = useState(false);
  const [users, setUsers] = useState<readonly SearchableUser[]>([]);

  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => {
    if (me) loadSearchHistory(me.id);
  }, [me]);

  // What's launched from the panel (its quick filters) also shows here, and closing the
  // search (the panel's X) empties the field.
  const launched = search.submitted;
  useEffect(() => {
    setText(launched?.text ?? '');
    setChips(launched?.chips ?? []);
    setError(null);
  }, [launched]);

  const inProgress = useMemo(
    () => filterInProgress(text, cursor, forms.alias),
    [text, cursor, forms],
  );
  const word = useMemo(() => wordInProgress(text, cursor), [text, cursor]);

  // The users for `de:` and `menciona:`, as you type. In a server it asks the gateway, so it
  // arrives a moment later; meanwhile, whatever there was.
  const userQuery =
    inProgress && (inProgress.key === 'de' || inProgress.key === 'menciona')
      ? inProgress.value
      : null;
  useEffect(() => {
    if (userQuery === null) return;
    let current = true;
    void searchUsers(userQuery).then((found) => {
      if (current) setUsers(found);
    });
    return () => {
      current = false;
    };
  }, [userQuery, searchUsers]);

  // Ctrl+F (⌘F) focuses the search while there's no dialog in front (in Settings, its own;
  // outside the app, the browser's).
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey)) return;
      if (event.altKey || event.shiftKey) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      setExpandedOnMobile(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const moveCursor = (position: number): void => {
    requestAnimationFrame(() => {
      inputRef.current?.setSelectionRange(position, position);
      setCursor(position);
    });
  };

  /** Replaces the [from, to) slice of the text with another and leaves the cursor after it. */
  const replace = (from: number, to: number, by: string): void => {
    const next = `${text.slice(0, from)}${by}${text.slice(to)}`;
    setText(next);
    setChosen(null);
    moveCursor(from + by.length);
  };

  const addChip = (chip: SearchChip, filter: TypedFilter): void => {
    setChips((current) => [...current, chip]);
    const withoutFilter = `${text.slice(0, filter.start)}${text.slice(filter.end)}`
      .replace(/\s{2,}/gu, ' ')
      .replace(/^\s+/u, '');
    setText(withoutFilter);
    setError(null);
    setChosen(null);
    moveCursor(Math.min(filter.start, withoutFilter.length));
    inputRef.current?.focus();
  };

  const removeChip = (position: number): void => {
    setChips((current) => current.filter((_, i) => i !== position));
    inputRef.current?.focus();
  };

  /**
   * Puts a chip back into the field, written out (`de:Ana`), with the cursor after it: its
   * suggestions show and Enter puts it back, corrected or the same.
   */
  const editChip = (position: number): void => {
    const chip = chips[position];
    if (!chip) return;
    const written = chipToEdit(chip, forms);
    setChips((current) => current.filter((_, i) => i !== position));
    setText(text.trim() === '' ? written : `${written} ${text.trimStart()}`);
    setError(null);
    setChosen(null);
    setOpen(true);
    inputRef.current?.focus();
    moveCursor(written.length);
  };

  /** Starts typing a filter: `key:` where the half-typed word was. */
  const startFilter = (key: FilterKey): void => {
    const written = `${forms.key[key]}:`;
    replace(word.from, cursor, written);
    setMoreFilters(false);
    inputRef.current?.focus();
  };

  /** What was typed by hand and not picked (`tiene:fotos` and Enter), turned into a chip. */
  const resolve = async (filter: TypedFilter): Promise<SearchChip | string> => {
    const value = filter.value.trim();
    switch (filter.key) {
      case 'tiene': {
        const content = contentTypeIn(forms, value);
        return content ? { type: 'tiene', value: content } : t('errors.content', { value });
      }
      case 'antes':
      case 'despues':
      case 'durante': {
        // `hoy` and `ayer` are stored in their canonical form and translated on render.
        const relative = relativeDateIn(forms, value);
        const range = searchDateRange(relative ?? value);
        return range
          ? {
              type: filter.key,
              text: relative ?? readableDate(range.from, range.to, f),
              from: range.from.toISOString(),
              to: range.to.toISOString(),
            }
          : t('errors.date', { value });
      }
      case 'fijado': {
        const pinned = pinnedIn(forms, value);
        return pinned === null
          ? t('errors.pinned', {
              value,
              key: forms.key.fijado,
              yes: forms.yes,
              no: forms.no,
            })
          : { type: 'fijado', value: pinned };
      }
      case 'en': {
        const channel = channels?.find(
          (candidate) =>
            normalizeSearchText(candidate.name) === normalizeSearchText(value.replace(/^#/u, '')),
        );
        return channel
          ? { type: 'en', id: channel.id, name: channel.name }
          : t('errors.channel', { value });
      }
      case 'de':
      case 'menciona': {
        const wanted = normalizeSearchText(value.replace(/^@/u, ''));
        const found = await searchUsers(value.replace(/^@/u, ''));
        const user =
          found.find(
            (candidate) =>
              normalizeSearchText(candidate.username) === wanted ||
              normalizeSearchText(candidate.name) === wanted,
          ) ?? (found.length === 1 ? found[0] : undefined);
        return user
          ? {
              type: filter.key,
              id: user.id,
              name: user.name,
              avatarUrl: user.avatarUrl,
              accentColor: user.accentColor,
            }
          : t('errors.person', { value });
      }
    }
  };

  const launch = (query: SearchQuery): void => {
    if (isEmptyQuery(query)) return;
    setText(query.text);
    setChips(query.chips);
    setError(null);
    setOpen(false);
    submitSearch(guildId, query, me?.id ?? null);
  };

  const runSearch = async (): Promise<void> => {
    const { filters } = parseSearchQuery(text, forms.alias);
    const added: SearchChip[] = [];
    for (const filter of filters) {
      if (filter.value.trim() === '') continue;
      const result = await resolve(filter);
      if (typeof result === 'string') {
        setError(result);
        setOpen(true);
        return;
      }
      added.push(result);
    }
    launch({ text: textWithoutFilters(text, filters), chips: [...chips, ...added] });
  };

  // --- What the dropdown shows ---

  // It's remade on every render: it's little, and this way each option picks with what there
  // is now.
  const sections = ((): readonly SuggestionSection[] => {
    if (inProgress) {
      const value = normalizeSearchText(inProgress.value);
      const startsWith = (candidate: string) => normalizeSearchText(candidate).startsWith(value);
      const pick = (chip: SearchChip) => () => {
        addChip(chip, inProgress);
      };
      let options: SuggestionOption[] = [];
      let note: string | undefined;

      switch (inProgress.key) {
        case 'de':
        case 'menciona':
          options = users.slice(0, 8).map((user) => ({
            key: user.id,
            icon: (
              <Avatar
                name={user.name}
                src={user.avatarUrl}
                accentColor={user.accentColor}
                size="xs"
              />
            ),
            title: user.name,
            detail: user.username,
            pick: pick({
              type: inProgress.key as 'de' | 'menciona',
              id: user.id,
              name: user.name,
              avatarUrl: user.avatarUrl,
              accentColor: user.accentColor,
            }),
          }));
          if (options.length === 0) note = t('notes.people');
          break;
        case 'tiene':
          options = CONTENT_TYPES.filter((contentType) =>
            startsWith(forms.content[contentType]),
          ).map((contentType) => ({
            key: contentType,
            icon: <FileText aria-hidden="true" className={ICON} />,
            title: forms.content[contentType],
            pick: pick({ type: 'tiene', value: contentType }),
          }));
          break;
        case 'antes':
        case 'despues':
        case 'durante': {
          const key = inProgress.key;
          // `Hoy` and `ayer`, in this language (or in Spanish), and stored canonical.
          const dates: {
            written: string;
            stored: string;
            range: ReturnType<typeof searchDateRange>;
          }[] = (
            [
              ['hoy', forms.today],
              ['ayer', forms.yesterday],
            ] as const
          )
            .filter(
              ([canonical, name]) =>
                normalizeSearchText(name).startsWith(value) || canonical.startsWith(value),
            )
            .map(([canonical, name]) => ({
              written: name,
              stored: canonical,
              range: searchDateRange(canonical),
            }));
          const typed =
            relativeDateIn(forms, inProgress.value) === null
              ? searchDateRange(inProgress.value)
              : null;
          if (typed) {
            const readable = readableDate(typed.from, typed.to, f);
            dates.unshift({ written: readable, stored: readable, range: typed });
          }
          options = dates.flatMap(({ written, stored, range }) =>
            range
              ? [
                  {
                    key: stored,
                    icon: <CalendarDays aria-hidden="true" className={ICON} />,
                    title: written.charAt(0).toUpperCase() + written.slice(1),
                    pick: pick({
                      type: key,
                      text: stored,
                      from: range.from.toISOString(),
                      to: range.to.toISOString(),
                    }),
                  },
                ]
              : [],
          );
          note = t('notes.date');
          break;
        }
        case 'en':
          options = (channels ?? [])
            .filter((channel) => startsWith(channel.name))
            .slice(0, 8)
            .map((channel) => ({
              key: channel.id,
              icon: <Hash aria-hidden="true" className={ICON} />,
              title: channel.name,
              pick: pick({ type: 'en', id: channel.id, name: channel.name }),
            }));
          if (channels === null) note = t('notes.inSingle');
          else if (options.length === 0) note = t('notes.inNone');
          break;
        case 'fijado':
          options = [
            { value: true, title: t('suggestions.onlyPinned') },
            { value: false, title: t('suggestions.withoutPinned') },
          ]
            .filter((option) => startsWith(option.title))
            .map((option) => ({
              key: String(option.value),
              icon: <Pin aria-hidden="true" className={ICON} />,
              title: option.title,
              pick: pick({ type: 'fijado', value: option.value }),
            }));
          break;
      }
      // While a filter is being typed, its first suggestion is what Enter or Tab put.
      return [
        {
          title: t(`suggestions.title.${FILTER_I18N_KEY[inProgress.key]}`),
          options: options.map((option) => ({ ...option, completes: true })),
          note,
        },
      ];
    }

    const filterOption = (
      key: FilterKey,
      title: string,
      detail: string,
      icon: ReactNode,
    ): SuggestionOption => ({
      key,
      icon,
      title,
      detail,
      pick: () => {
        startFilter(key);
      },
    });
    // The detail shows how it's written, with the active language's key.
    const how = (key: FilterKey) => ({ key: forms.key[key] });
    const main: SuggestionOption[] = [
      filterOption(
        'de',
        t('filters.from.title'),
        t('filters.from.detail', how('de')),
        <UserRound aria-hidden="true" className={ICON} />,
      ),
      filterOption(
        'tiene',
        t('filters.has.title'),
        t('filters.has.detail', {
          ...how('tiene'),
          link: forms.content.link,
          embed: forms.content.embed,
          file: forms.content.file,
        }),
        <FileText aria-hidden="true" className={ICON} />,
      ),
      filterOption(
        'menciona',
        t('filters.mentions.title'),
        t('filters.mentions.detail', how('menciona')),
        <AtSign aria-hidden="true" className={ICON} />,
      ),
    ];
    const more: SuggestionOption[] = [
      filterOption(
        'antes',
        t('filters.before.title'),
        t('filters.before.detail', how('antes')),
        <CalendarDays aria-hidden="true" className={ICON} />,
      ),
      filterOption(
        'despues',
        t('filters.after.title'),
        t('filters.after.detail', how('despues')),
        <CalendarDays aria-hidden="true" className={ICON} />,
      ),
      filterOption(
        'durante',
        t('filters.during.title'),
        t('filters.during.detail', how('durante')),
        <CalendarDays aria-hidden="true" className={ICON} />,
      ),
      ...(channels === null
        ? []
        : [
            filterOption(
              'en',
              t('filters.in.title'),
              t('filters.in.detail', how('en')),
              <Hash aria-hidden="true" className={ICON} />,
            ),
          ]),
      filterOption(
        'fijado',
        t('filters.pinned.title'),
        t('filters.pinned.detail', { ...how('fijado'), yes: forms.yes }),
        <Pin aria-hidden="true" className={ICON} />,
      ),
    ];

    // A half-typed word that starts a key (`me`, `ti`): the filter is offered. The active
    // language's key and the Spanish one both work. From three letters (`fro`, `tie`) it's
    // highlighted, and Enter or Tab complete it; with fewer, Enter searches the word.
    if (word.word !== '' && !word.word.includes(':')) {
      const typed = normalizeSearchText(word.word);
      const matching = [...main, ...more]
        .filter((option) => {
          const key = option.key as FilterKey;
          return normalizeSearchText(forms.key[key]).startsWith(typed) || key.startsWith(typed);
        })
        .map((option) => {
          const key = option.key as FilterKey;
          return {
            ...option,
            completes: startsFilterKey(word.word, [forms.key[key], key]),
          };
        });
      const searchNow: SuggestionOption = {
        key: 'search',
        icon: <Search aria-hidden="true" className={ICON} />,
        title: (
          <SafeTrans
            t={t}
            i18nKey="suggestions.searchText"
            values={{ text: text.trim() }}
            components={{ strong: <span className="font-semibold text-primary" /> }}
          />
        ),
        pick: () => {
          void runSearch();
        },
      };
      return [
        { title: t('sections.search'), options: [searchNow] },
        ...(matching.length > 0 ? [{ title: t('sections.filters'), options: matching }] : []),
      ];
    }

    const withMore: SuggestionOption[] = [
      ...main,
      {
        key: 'more',
        icon: <ListFilter aria-hidden="true" className={ICON} />,
        title: (
          <span className="flex items-center gap-1">
            {t('filters.more.title')}
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'size-3.5 text-muted transition-transform duration-150 ease-out',
                moreFilters && 'rotate-180',
              )}
            />
          </span>
        ),
        detail: channels === null ? t('filters.more.detail') : t('filters.more.detailWithChannel'),
        pick: () => {
          setMoreFilters((value) => !value);
        },
      },
      ...(moreFilters ? more : []),
    ];

    const recent = history.slice(0, 5).map((query): SuggestionOption => ({
      key: `history-${queryAsText(query)}`,
      icon: <Clock aria-hidden="true" className={ICON} />,
      // It's stored canonical; it's shown with the active language's keys.
      title: <span className="truncate">{queryAsText(query, forms)}</span>,
      pick: () => {
        launch(query);
      },
      // Tab copies it into the field without searching, to touch it up.
      complete: () => {
        setChips(query.chips);
        setText(query.text);
        setError(null);
        setChosen(null);
        moveCursor(query.text.length);
      },
    }));

    return [
      { title: t('sections.filters'), options: withMore },
      ...(recent.length > 0
        ? [
            {
              title: t('sections.history'),
              options: recent,
              extra: (
                <IconButton
                  label={t('history.delete')}
                  size="xs"
                  onClick={() => {
                    clearSearchHistory(me?.id ?? null);
                    inputRef.current?.focus();
                  }}
                >
                  <Trash2 aria-hidden="true" />
                </IconButton>
              ),
            },
          ]
        : []),
    ];
  })();

  const options = sections.flatMap((section) => section.options);
  const suggested = options.findIndex((option) => option.completes === true);
  const dropdown: SearchDropdownState = {
    open,
    total: options.length,
    picked: chosen,
    suggested: suggested === -1 ? null : suggested,
  };
  const highlightedIndex = highlightedOption(dropdown);
  const highlighted = highlightedIndex === null ? undefined : options[highlightedIndex];
  const optionId = (key: string) => `${listId}-${key.replaceAll(/[^\w-]/gu, '_')}`;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      // Closed, the first arrow only opens it (without highlight): the second one picks.
      if (!open) {
        setOpen(true);
        return;
      }
      setChosen(moveSelection(dropdown, event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const action = enterAction(dropdown, hasSomethingToSearch(text, chips.length));
      if (action.kind === 'pick') options[action.index]?.pick();
      else if (action.kind === 'search') void runSearch();
      else setOpen(true);
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey) {
      const index = tabAction(dropdown);
      const option = index === null ? undefined : options[index];
      // With nothing highlighted, Tab goes to the next control, as always.
      if (!option || option.key === 'search') return;
      event.preventDefault();
      (option.complete ?? option.pick)();
      return;
    }
    if (event.key === 'Escape') {
      // First it closes the dropdown; then it leaves the field. It never erases what's typed:
      // that's what its X is for.
      if (open) {
        event.preventDefault();
        setOpen(false);
      } else {
        inputRef.current?.blur();
      }
      return;
    }
    if (
      event.key === 'Backspace' &&
      inputRef.current?.selectionStart === 0 &&
      inputRef.current.selectionEnd === 0 &&
      chips.length > 0
    ) {
      event.preventDefault();
      removeChip(chips.length - 1);
    }
  };

  const filled = text !== '' || chips.length > 0;

  return (
    <div
      ref={containerRef}
      role="search"
      // On mobile it isn't the reference: the expanded field and its list are placed over the
      // whole header.
      className="flex items-center md:relative"
      onBlur={(event) => {
        if (!containerRef.current?.contains(event.relatedTarget)) {
          setOpen(false);
          if (!filled) setExpandedOnMobile(false);
        }
      }}
    >
      {/* On mobile, a magnifying glass: the field doesn't fit in the header with everything else. */}
      <IconButton
        label={t('box.searchMessages')}
        className={cn('md:hidden', expandedOnMobile && 'invisible')}
        onClick={() => {
          setExpandedOnMobile(true);
          requestAnimationFrame(() => inputRef.current?.focus());
        }}
      >
        <Search aria-hidden="true" />
      </IconButton>

      <div
        className={cn(
          'flex h-8 items-center gap-1 rounded-ui bg-surface-ground pl-1.5 pr-1 shadow-[inset_0_0_0_1px_var(--border)] transition-[width,box-shadow] duration-200 ease-out focus-within:shadow-[inset_0_0_0_2px_var(--accent-hover)]',
          'md:w-44 md:focus-within:w-72',
          filled && 'md:w-72',
          // On mobile it takes the whole header while searching.
          expandedOnMobile
            ? 'max-md:absolute max-md:inset-x-3 max-md:top-3 max-md:z-30'
            : 'max-md:hidden',
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
          {chips.map((chip, position) => (
            <span
              key={`${chip.type}-${chipValue(chip)}-${String(position)}`}
              className="flex h-6 shrink-0 animate-[pop-in_120ms_var(--ease-out)] items-center rounded-[6px] bg-surface-hover pl-0.5 pr-0.5 text-xs text-secondary"
            >
              {/* Clicking it puts it back into the field, written out, to correct it; the X removes it. */}
              <button
                type="button"
                aria-label={t('box.editFilter', {
                  label: t(`chips.${FILTER_I18N_KEY[chip.type]}`),
                  value: chipValue(chip, forms),
                })}
                onClick={() => {
                  editChip(position);
                }}
                className="flex h-5 min-w-0 items-center gap-1 rounded-[4px] px-1 outline-none hover:bg-surface-overlay focus-visible:outline-2 focus-visible:outline-accent-hover"
              >
                {t('chips.withColon', { label: t(`chips.${FILTER_I18N_KEY[chip.type]}`) })}
                {chip.type === 'de' || chip.type === 'menciona' ? (
                  <Avatar
                    name={chip.name}
                    src={chip.avatarUrl}
                    accentColor={chip.accentColor}
                    size="xs"
                    className="size-4"
                  />
                ) : null}
                <span className="max-w-32 truncate font-medium text-primary">
                  {chipValue(chip, forms)}
                </span>
              </button>
              <button
                type="button"
                aria-label={t('box.removeFilter', {
                  label: t(`chips.${FILTER_I18N_KEY[chip.type]}`),
                  value: chipValue(chip, forms),
                })}
                onClick={() => {
                  removeChip(position);
                }}
                className="flex size-5 items-center justify-center rounded-[4px] text-muted outline-none hover:bg-surface-overlay hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            role="combobox"
            aria-label={placeholder}
            aria-expanded={open}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={highlighted ? optionId(highlighted.key) : undefined}
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            placeholder={chips.length > 0 ? '' : placeholder}
            value={text}
            onFocus={() => {
              setOpen(true);
              // With the results hidden (it jumped to a message on mobile), they come back.
              openSearch(guildId);
            }}
            onChange={(event) => {
              setText(event.target.value);
              setCursor(event.target.selectionStart ?? event.target.value.length);
              setChosen(null);
              setError(null);
              setOpen(true);
            }}
            onSelect={(event) => {
              const position = event.currentTarget.selectionStart ?? 0;
              // Moving the cursor changes what's suggested: the chosen one stops counting.
              if (position !== cursor) setChosen(null);
              setCursor(position);
            }}
            onKeyDown={onKeyDown}
            // Cut with an ellipsis when it does not fit ("Search Book Cl…"), not clipped.
            className="h-full min-w-16 flex-1 text-ellipsis bg-transparent px-1 text-sm text-primary outline-none placeholder:text-muted max-md:text-base"
          />
        </div>
        {filled ? (
          <IconButton
            tooltip={false}
            label={t('box.clear')}
            size="xs"
            className="size-6 shrink-0"
            onClick={() => {
              setText('');
              setChips([]);
              setError(null);
              inputRef.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </IconButton>
        ) : (
          <Search aria-hidden="true" className="mr-1 size-4 shrink-0 text-muted" />
        )}
      </div>

      {open ? (
        <div
          className={cn(
            'absolute right-0 top-[calc(100%+6px)] z-40 flex max-h-[min(70vh,560px)] w-[min(380px,calc(100vw-24px))] origin-top-right animate-[pop-in_150ms_var(--ease-out)] flex-col overflow-y-auto rounded-card bg-surface-overlay p-1.5 shadow-overlay',
            expandedOnMobile && 'max-md:inset-x-3 max-md:w-auto',
          )}
        >
          {error ? (
            <p
              role="alert"
              className="mx-1 mb-1 rounded-ui bg-danger/10 px-2.5 py-2 text-sm text-danger-text text-pretty"
            >
              {error}
            </p>
          ) : null}
          <div id={listId} role="listbox" aria-label={t('box.suggestions')}>
            {sections.map((section) => (
              <div key={section.title} role="group" aria-label={section.title}>
                <div className="flex h-8 items-center justify-between pl-2.5 pr-1">
                  <span className="text-xs font-medium text-muted">{section.title}</span>
                  {section.extra}
                </div>
                {section.options.map((option) => {
                  const marked = option === highlighted;
                  return (
                    <div
                      key={option.key}
                      id={optionId(option.key)}
                      role="option"
                      aria-selected={marked}
                      // Focus stays in the field: that way the arrows keep working.
                      onPointerDown={(event) => {
                        event.preventDefault();
                      }}
                      onClick={option.pick}
                      className={cn(
                        'flex min-h-9 cursor-pointer select-none items-center gap-2.5 rounded-ui px-2.5 py-1.5 text-base transition-colors duration-100 ease-out',
                        // The pointer lights it on hover, but doesn't pick: Enter still searches.
                        marked
                          ? 'bg-surface-hover text-primary'
                          : 'text-secondary hover:bg-surface-hover hover:text-primary',
                      )}
                    >
                      {option.icon}
                      {/* The detail goes below: beside it, in 380 px, it ate the title. */}
                      <span className="flex min-w-0 flex-1 flex-col leading-tight">
                        <span className="truncate">{option.title}</span>
                        {option.detail ? (
                          <span className="truncate pt-0.5 text-xs text-muted">
                            {option.detail}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
                {section.note ? (
                  <p className="px-2.5 pb-1.5 pt-1 text-xs text-muted text-pretty">
                    {section.note}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
          {/* What isn't seen doesn't exist: the shortcuts, at the bottom and dimmed. */}
          <p className="mt-1 flex items-center gap-1.5 border-t border-line px-2.5 pb-1 pt-2 text-xs text-muted">
            <Keyboard aria-hidden="true" className="size-3.5" />
            <span>
              <SafeTrans
                t={t}
                i18nKey={highlighted ? 'keybinds.choose' : 'keybinds.text'}
                components={{ key: <kbd className="font-sans font-medium text-secondary" /> }}
              />
              {kind === 'server' ? null : ` ${t('keybinds.onlyHere')}`}
            </span>
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The search results, in the right column (docs/08): how many there are, the quick
 * filters, the sort order and the options at the top; below, the messages grouped by
 * conversation, with the search terms highlighted. Clicking one jumps to it in the
 * conversation.
 *
 * Virtualised, like every message list, and paged: the next page is
 * requested when getting close to the end.
 */
import type { Message, SearchSort } from '@klang/shared';
import {
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
  Skeleton,
  cn,
} from '@klang/ui';
import { Check, SlidersHorizontal, X } from '@klang/ui/icons';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { TFunction } from 'i18next';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ChevronDown,
  Hash,
  ListFilter,
  Search,
  TextSearch,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { selectUser, useGatewayStore } from '../lib/gateway-store.js';
import {
  clearSearchHistory,
  submitSearch,
  setHideBlocked,
  setSearchSort,
  searchTermsOf,
  useSearch,
  usePlaceSearch,
  useSearchResults,
  type SearchChip,
} from '../lib/search.js';
import { senderName } from '../lib/webhooks.js';

import type { MentionContext } from './conversation.js';
import { MessageListItem } from './message-list-item.js';

type Row =
  | { readonly kind: 'channel'; readonly key: string; readonly channelId: string }
  | { readonly kind: 'message'; readonly key: string; readonly message: Message };

/** The sort orders; their name and detail, in `search:results.orders.<value>`. */
const SORT_ORDERS: readonly { value: SearchSort; Icon: LucideIcon }[] = [
  { value: 'recent', Icon: ArrowDownWideNarrow },
  { value: 'oldest', Icon: ArrowUpNarrowWide },
  { value: 'relevance', Icon: TextSearch },
];

/**
 * The filters that are added and removed with one click, without typing them. Their
 * name, in `search:results.quick.<key>`.
 */
const QUICK_FILTERS: readonly {
  // i18n key suffixes.
  key: 'pinned' | 'link' | 'image' | 'video' | 'file' | 'embed';
  token: SearchChip;
}[] = [
  { key: 'pinned', token: { type: 'fijado', value: true } },
  { key: 'link', token: { type: 'tiene', value: 'link' } },
  { key: 'image', token: { type: 'tiene', value: 'image' } },
  { key: 'video', token: { type: 'tiene', value: 'video' } },
  { key: 'file', token: { type: 'tiene', value: 'file' } },
  { key: 'embed', token: { type: 'tiene', value: 'embed' } },
];

function sameToken(a: SearchChip, b: SearchChip): boolean {
  return (
    a.type === b.type &&
    (a.type === 'fijado' || a.type === 'tiene') &&
    'value' in b &&
    a.value === b.value
  );
}

function howMany(
  total: number | null | undefined,
  capped: boolean,
  t: TFunction<'search'>,
): string {
  if (total === null || total === undefined) return t('results.searching');
  if (capped) return t('results.moreThan', { count: total });
  if (total === 0) return t('results.none');
  return t('results.total', { count: total });
}

export function SearchResults({
  guildId,
  type,
  channelName,
  mentions,
  colorOf,
  onJump,
  onClose,
}: {
  readonly guildId: string;
  readonly type: 'dm' | 'group' | 'server';
  /** The name of a server channel (for the result groups). */
  readonly channelName: (channelId: string) => string | null;
  readonly mentions: MentionContext;
  readonly colorOf: (userId: string) => number | null;
  readonly onJump: (message: Message) => void;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('search');
  const me = useGatewayStore(selectUser);
  const search = usePlaceSearch(guildId);
  const hideBlocked = useSearch((state) => state.hideBlocked);
  const results = useSearchResults(guildId);
  const scrollRef = useRef<HTMLDivElement>(null);

  const launched = search.submitted;
  const terms = useMemo(() => (launched ? searchTermsOf(launched) : []), [launched]);
  const first = results.data?.pages[0];

  /** The messages, with a header every time the channel changes (only in servers). */
  const rows = useMemo((): Row[] => {
    const list: Row[] = [];
    let previous: string | null = null;
    for (const message of (results.data?.pages ?? []).flatMap((page) => page.messages)) {
      if (type === 'server' && message.channelId !== previous) {
        list.push({
          kind: 'channel',
          key: `channel-${message.channelId}-${message.id}`,
          channelId: message.channelId,
        });
      }
      previous = message.channelId;
      list.push({ kind: 'message', key: message.id, message });
    }
    return list;
  }, [results.data, type]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === 'channel' ? 32 : 88),
    overscan: 8,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  // The next page, when getting close to the end.
  const last = virtualizer.getVirtualItems().at(-1)?.index ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = results;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && last >= rows.length - 6) void fetchNextPage();
  }, [last, rows.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  // Every new search starts at the top.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [search.round, search.sort]);

  const toggle = (quick: SearchChip): void => {
    if (!launched) return;
    const applied = launched.chips.some((token) => sameToken(token, quick));
    submitSearch(
      guildId,
      {
        text: launched.text,
        chips: applied
          ? launched.chips.filter((token) => !sameToken(token, quick))
          : // "Pinned" is a single one: the new one replaces whatever was there.
            [
              ...launched.chips.filter(
                (token) => !(quick.type === 'fijado' && token.type === 'fijado'),
              ),
              quick,
            ],
      },
      me?.id ?? null,
    );
  };

  /** The arrows go from one result to the next, even if it isn't rendered yet. */
  const move = (event: KeyboardEvent<HTMLButtonElement>, messageId: string): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const messages = rows.flatMap((row, index) => (row.kind === 'message' ? [index] : []));
    const current = messages.findIndex((index) => rows[index]?.key === messageId);
    const next = messages[current + (event.key === 'ArrowDown' ? 1 : -1)];
    if (next === undefined) return;
    virtualizer.scrollToIndex(next, { align: 'auto' });
    const key = rows[next]?.key ?? '';
    requestAnimationFrame(() => {
      scrollRef.current?.querySelector<HTMLElement>(`[data-result="${key}"]`)?.focus();
    });
  };

  const error = results.error;
  const errorText =
    error instanceof ApiRequestError && error.status === 429
      ? t('results.errors.tooMany')
      : error instanceof ApiRequestError
        ? error.message
        : t('results.errors.offline');

  return (
    <aside
      aria-label={t('results.label')}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) onClose();
      }}
      className="flex w-search shrink-0 flex-col border-l border-line bg-surface-base max-lg:absolute max-lg:bottom-0 max-lg:right-0 max-lg:top-14 max-lg:z-20 max-lg:animate-[fade-in_160ms_var(--ease-out)] max-lg:shadow-overlay max-md:left-0 max-md:w-auto"
    >
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-line pl-4 pr-2">
        <h2 role="status" className="min-w-0 flex-1 truncate text-base font-semibold" data-tabular>
          {results.isError
            ? t('results.noResults')
            : howMany(first?.total, first?.capped ?? false, t)}
        </h2>

        <Menu>
          <MenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="gap-1 px-2"
              aria-label={t('results.filters')}
            >
              <ListFilter aria-hidden="true" className="size-4 sm:hidden" />
              <span className="max-sm:hidden">{t('results.filters')}</span>
              <ChevronDown aria-hidden="true" className="size-3.5 max-sm:hidden" />
            </Button>
          </MenuTrigger>
          <MenuContent>
            <MenuLabel>{t('results.onlyWith')}</MenuLabel>
            {QUICK_FILTERS.map((quick) => {
              const applied =
                launched?.chips.some((token) => sameToken(token, quick.token)) ?? false;
              return (
                <MenuItem
                  key={quick.key}
                  onSelect={() => {
                    toggle(quick.token);
                  }}
                >
                  <span data-still-icons className="flex size-4 items-center justify-center">
                    {applied ? <Check aria-hidden="true" /> : null}
                  </span>
                  <span className="flex-1">{t(`results.quick.${quick.key}`)}</span>
                  <span className="sr-only">{applied ? t('results.applied') : ''}</span>
                </MenuItem>
              );
            })}
          </MenuContent>
        </Menu>

        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="sm" className="gap-1 px-2" aria-label={t('results.sort')}>
              <ArrowDownWideNarrow aria-hidden="true" className="size-4 sm:hidden" />
              <span className="max-sm:hidden">{t('results.sort')}</span>
              <ChevronDown aria-hidden="true" className="size-3.5 max-sm:hidden" />
            </Button>
          </MenuTrigger>
          <MenuContent className="w-64">
            <MenuRadioGroup
              value={search.sort}
              onValueChange={(order) => {
                setSearchSort(guildId, order);
              }}
            >
              {SORT_ORDERS.map((order) => (
                <MenuRadioItem
                  key={order.value}
                  value={order.value}
                  icon={<order.Icon className="size-4 text-secondary" />}
                  label={t(`results.orders.${order.value}.name`)}
                  description={t(`results.orders.${order.value}.detail`)}
                />
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>

        <Menu>
          <MenuTrigger asChild>
            <IconButton label={t('results.options')} tooltip={false} size="sm">
              <SlidersHorizontal aria-hidden="true" />
            </IconButton>
          </MenuTrigger>
          <MenuContent className="w-72">
            <MenuItem
              onSelect={() => {
                setHideBlocked(!hideBlocked);
              }}
            >
              <span data-still-icons className="flex size-4 items-center justify-center">
                {hideBlocked ? <Check aria-hidden="true" /> : null}
              </span>
              <span className="flex-1">{t('results.hideBlocked')}</span>
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              danger
              onSelect={() => {
                clearSearchHistory(me?.id ?? null);
              }}
            >
              <Trash2 aria-hidden="true" />
              {t('results.clearHistory')}
            </MenuItem>
          </MenuContent>
        </Menu>

        <IconButton label={t('results.close')} size="sm" onClick={onClose}>
          <X aria-hidden="true" />
        </IconButton>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {results.isPending && launched ? (
          <div aria-hidden="true" className="flex flex-col gap-5 p-3">
            {['w-3/4', 'w-1/2', 'w-2/3', 'w-2/5'].map((width, index) => (
              <div key={width} className="flex gap-3" style={{ opacity: 1 - index * 0.18 }}>
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex flex-1 flex-col gap-2 pt-1">
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className={`h-3 ${width}`} />
                </div>
              </div>
            ))}
          </div>
        ) : results.isError ? (
          <p role="alert" className="p-3 text-sm text-danger-text text-pretty">
            {errorText}
          </p>
        ) : rows.length === 0 ? (
          <div className="flex animate-[rise-in_360ms_var(--ease-out)_both] flex-col items-center gap-3 px-6 py-16 text-center">
            <span className="mb-1 flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary shadow-raised">
              <Search aria-hidden="true" className="size-[22px]" />
            </span>
            <h3 className="text-lg font-semibold text-balance">{t('results.empty.title')}</h3>
            <p className="max-w-72 text-base text-secondary text-pretty">
              {t('results.empty.text')}{' '}
              {launched && launched.chips.length > 0
                ? t('results.empty.withFilters')
                : t('results.empty.withoutFilters')}
            </p>
            {launched && launched.chips.length > 0 ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  submitSearch(guildId, { text: launched.text, chips: [] }, me?.id ?? null);
                }}
              >
                {t('results.empty.removeFilters')}
              </Button>
            ) : null}
          </div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index];
              if (!row) return null;
              return (
                <div
                  key={item.key}
                  ref={virtualizer.measureElement}
                  data-index={item.index}
                  className="absolute left-0 top-0 w-full"
                  style={{ transform: `translateY(${String(item.start)}px)` }}
                >
                  {row.kind === 'channel' ? (
                    <h3 className="flex items-center gap-1 px-3 pb-1 pt-3 text-xs font-medium text-muted">
                      <Hash aria-hidden="true" className="size-3.5" />
                      {channelName(row.channelId) ?? t('results.channel')}
                    </h3>
                  ) : (
                    <button
                      type="button"
                      data-result={row.key}
                      onClick={() => {
                        onJump(row.message);
                      }}
                      onKeyDown={(event) => {
                        move(event, row.key);
                      }}
                      aria-label={t('results.goToMessageOf', {
                        name: senderName(row.message, t('results.someone'), (id) =>
                          mentions.nickname?.(id),
                        ),
                      })}
                      className={cn(
                        'reveal relative block w-full rounded-card p-3 text-left outline-none transition-colors duration-150 ease-out',
                        'hover:bg-surface-raised',
                        'focus-visible:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent-hover',
                      )}
                    >
                      <MessageListItem
                        message={row.message}
                        terms={terms}
                        mentions={mentions}
                        authorColor={row.message.author ? colorOf(row.message.author.id) : null}
                      />
                      <span
                        aria-hidden="true"
                        className="revealable absolute right-2 top-2 rounded-ui bg-surface-overlay px-2 py-0.5 text-xs font-medium text-secondary shadow-overlay"
                      >
                        {t('pinned.jump')}
                      </span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {isFetchingNextPage ? (
          <p className="flex h-10 items-center justify-center gap-2 text-sm text-muted">
            <span className="size-3 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
            {t('results.loadingMore')}
          </p>
        ) : null}
      </div>
    </aside>
  );
}

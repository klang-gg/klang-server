/**
 * The quick switcher (docs/08, quick switcher): Ctrl+K (⌘K on macOS) anywhere in the app,
 * also inside the composer and in the desktop app, opens a field and a list; typing narrows
 * it, the arrows choose and Enter takes you there.
 *
 * Everything comes from memory (lib/quick-switcher.ts): it opens and answers within the
 * frame. The list is virtualized: with many servers it can hold hundreds of rows.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { Avatar, CountBadge, Dialog, DialogContent, DialogTitle, IconButton, cn } from '@klang/ui';
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Hash, Search, Volume2 } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';

import { useOpenDirectMessage } from '../lib/conversations.js';
import { notifyFailure } from '../lib/menu-actions.js';
import {
  getRecents,
  isSwitcherShortcut,
  placeOf,
  rankSwitcher,
  rememberVisit,
  switcherItems,
  type RankedItem,
  type SwitcherItem,
} from '../lib/quick-switcher.js';

import { MuteIndicator } from './mute.js';

/** Whether it's open: the shortcut and the button of the DM list open it from anywhere. */
const useQuickSwitcherState = create<{ readonly open: boolean }>(() => ({ open: false }));

export function openQuickSwitcher(): void {
  useQuickSwitcherState.setState({ open: true });
}

function setOpen(open: boolean): void {
  useQuickSwitcherState.setState({ open });
}

const isMac = (): boolean => /Mac|iPhone|iPad/.test(navigator.userAgent);

/** The shortcut as each system writes it, for the tooltip and the button. */
export function switcherShortcutLabel(): string {
  return isMac() ? '⌘K' : 'Ctrl+K';
}

/**
 * Whether a dialog of the app is open in front (Settings, a confirmation): the shortcut
 * doesn't open another on top. A popover (a profile card) isn't one: it gives way.
 */
export function modalInFront(): boolean {
  return [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(
    (element) =>
      !element.closest('[data-radix-popper-content-wrapper]') &&
      element.querySelector(':scope > [data-quick-switcher]') === null,
  );
}

/**
 * Mounted once, in the app's frame: it listens for the shortcut, remembers where you go (for
 * the "recent" ones) and paints the dialog while it's open.
 */
export function QuickSwitcher() {
  const open = useQuickSwitcherState((state) => state.open);
  const router = useRouter();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isSwitcherShortcut(event, isMac())) return;
      const isOpen = useQuickSwitcherState.getState().open;
      if (!isOpen && modalInFront()) return;
      // Before the composer or the browser (Chrome's address bar, Firefox's search): in
      // the capture phase and without letting it go on.
      event.preventDefault();
      event.stopPropagation();
      setOpen(!isOpen);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, []);

  // Where you go, from wherever you go (the lists, a link, a notification): the recent ones.
  useEffect(
    () =>
      router.subscribe('onResolved', ({ toLocation }) => {
        rememberVisit(
          placeOf(toLocation.pathname, useGatewayStore.getState().privateChannels),
          Date.now(),
        );
      }),
    [router],
  );

  // Choosing a place closes it and takes you there: the focus doesn't go back to what's
  // left behind, and what you type next goes to that conversation's box
  // (type-without-focus.ts). Closing with Escape gives it back to where it was.
  const leaving = useRef(false);
  const onGo = useCallback(() => {
    leaving.current = true;
    setOpen(false);
  }, []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        bare
        // Not centred: at a fixed height, so the field doesn't jump while the list grows or
        // shrinks with what you type.
        className="top-[14dvh] max-h-[72dvh] max-w-[36rem] translate-y-0 max-sm:top-4"
        onCloseAutoFocus={(event) => {
          if (leaving.current) event.preventDefault();
          leaving.current = false;
        }}
      >
        {/* Mounted only while it's open (and while it leaves): closed, a message that
            arrives repaints nothing here. */}
        <SwitcherBody onGo={onGo} />
      </DialogContent>
    </Dialog>
  );
}

/** The DM list's button, for whoever doesn't know the shortcut (and on touch screens). */
export function QuickSwitcherButton({ className }: { readonly className?: string }) {
  const { t } = useTranslation('search');
  return (
    <IconButton
      size="sm"
      label={t('switcher.open', { shortcut: switcherShortcutLabel() })}
      className={className}
      onClick={openQuickSwitcher}
    >
      <Search aria-hidden="true" />
    </IconButton>
  );
}

const ROW_HEIGHT = 40;
const ROW_GAP = 2;
/** Eight rows and a half: the half says there's more below. */
const LIST_MAX_HEIGHT = ROW_HEIGHT * 8.5 + ROW_GAP * 8;

function SwitcherBody({ onGo }: { readonly onGo: () => void }) {
  const { t } = useTranslation('search');
  const navigate = useNavigate();
  const openDm = useOpenDirectMessage();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  // Only while open: a message that arrives with it closed repaints nothing here.
  const servers = useGatewayStore((state) => state.servers);
  const privateChannels = useGatewayStore((state) => state.privateChannels);
  const relationships = useGatewayStore((state) => state.relationships);
  const readStates = useGatewayStore((state) => state.readStates);
  const lastMessages = useGatewayStore((state) => state.lastMessages);
  const mutedGuilds = useGatewayStore((state) => state.mutedGuilds);
  const mutedChannels = useGatewayStore((state) => state.mutedChannels);

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  // When it opened: the recent ones and the place you're in, frozen while it's open.
  const [opened] = useState(() => ({
    now: Date.now(),
    recents: getRecents(),
    current: placeOf(pathname, privateChannels)[0] ?? null,
  }));

  const items = useMemo(
    () =>
      switcherItems(
        {
          servers,
          privateChannels,
          relationships,
          readStates,
          lastMessages,
          mutedGuilds,
          mutedChannels,
        },
        opened.now,
      ),
    [
      servers,
      privateChannels,
      relationships,
      readStates,
      lastMessages,
      mutedGuilds,
      mutedChannels,
      opened.now,
    ],
  );
  const results = useMemo(
    () => rankSwitcher(items, query, opened.recents, opened.now, opened.current),
    [items, query, opened],
  );
  const selected = Math.min(active, Math.max(0, results.length - 1));

  const listId = useId();
  const optionId = (index: number): string => `${listId}-${String(index)}`;
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: results.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    gap: ROW_GAP,
    overscan: 6,
    paddingStart: 6,
    paddingEnd: 6,
    scrollPaddingStart: 6,
    scrollPaddingEnd: 6,
  });

  const choose = useCallback(
    (index: number) => {
      setActive(index);
      virtualizer.scrollToIndex(index, { align: 'auto' });
    },
    [virtualizer],
  );

  const go = (ranked: RankedItem | undefined): void => {
    if (!ranked) return;
    const { item } = ranked;
    onGo();
    if (item.kind === 'server' && item.guildId) {
      void navigate({ to: '/servers/$guildId', params: { guildId: item.guildId } });
    } else if (item.kind === 'channel' && item.guildId && item.channelId) {
      void navigate({
        to: '/servers/$guildId/$channelId',
        params: { guildId: item.guildId, channelId: item.channelId },
      });
    } else if ((item.kind === 'dm' || item.kind === 'group') && item.channelId) {
      void navigate({ to: '/messages/$channelId', params: { channelId: item.channelId } });
    } else if (item.kind === 'friend' && item.userId) {
      // The only one that asks the API: there's no DM yet (or you closed it).
      // With the promise and not with `mutate`'s callbacks: this closes right away, and
      // those don't run once the dialog has gone.
      openDm.mutateAsync(item.userId).then(
        (channel) => {
          void navigate({ to: '/messages/$channelId', params: { channelId: channel.channelId } });
        },
        (error: unknown) => {
          notifyFailure(error, t('switcher.openFailed', { name: item.name }));
        },
      );
    }
  };

  const typed = query.trim();
  return (
    <div data-quick-switcher="" className="contents">
      <DialogTitle className="sr-only">{t('switcher.title')}</DialogTitle>
      <div className="flex shrink-0 items-center gap-3 border-b border-line px-4">
        <Search aria-hidden="true" className="size-[18px] shrink-0 text-muted" />
        <input
          role="combobox"
          aria-label={t('switcher.label')}
          aria-expanded={true}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? optionId(selected) : undefined}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder={t('switcher.placeholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
            virtualizer.scrollToOffset(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (results.length === 0) return;
              const step = event.key === 'ArrowDown' ? 1 : -1;
              choose((selected + step + results.length) % results.length);
            } else if (event.key === 'PageDown' || event.key === 'PageUp') {
              event.preventDefault();
              if (results.length === 0) return;
              const step = event.key === 'PageDown' ? 8 : -8;
              choose(Math.min(results.length - 1, Math.max(0, selected + step)));
            } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              go(results[selected]);
            } else if (event.key === 'Tab') {
              // The focus stays in the field: the list is driven from here.
              event.preventDefault();
            }
          }}
          className="h-14 min-w-0 flex-1 bg-transparent text-lg text-primary outline-none placeholder:text-muted max-sm:text-base"
        />
        <kbd className="shrink-0 rounded-[6px] bg-surface-hover px-1.5 py-px font-sans text-2xs text-muted max-sm:hidden">
          Esc
        </kbd>
      </div>

      <div
        ref={scroller}
        className="min-h-0 overflow-y-auto overscroll-contain"
        style={{ maxHeight: LIST_MAX_HEIGHT }}
      >
        <div
          id={listId}
          role="listbox"
          aria-label={t('switcher.results')}
          className="relative mx-1.5"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((row) => {
            const ranked = results[row.index];
            if (!ranked) return null;
            return (
              <SwitcherRow
                key={ranked.item.key}
                id={optionId(row.index)}
                ranked={ranked}
                selected={row.index === selected}
                top={row.start}
                onHover={() => {
                  if (row.index !== selected) setActive(row.index);
                }}
                onChoose={() => {
                  go(ranked);
                }}
              />
            );
          })}
        </div>
        {results.length === 0 ? (
          <p role="status" className="px-4 py-6 text-center text-sm text-muted text-pretty">
            {typed === '' || /^[#!@*]$/.test(typed)
              ? t('switcher.empty')
              : t('switcher.nothing', { query: typed })}
          </p>
        ) : null}
      </div>

      <SwitcherFooter />
    </div>
  );
}

/** The letters that matched, lit; the rest, as they are. */
function Highlighted({
  text,
  ranges,
}: {
  readonly text: string;
  readonly ranges: RankedItem['ranges'];
}): ReactNode {
  if (ranges.length === 0) return text;
  const pieces: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) pieces.push(text.slice(at, start));
    pieces.push(
      <mark key={start} className="bg-transparent text-accent-text">
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < text.length) pieces.push(text.slice(at));
  return pieces;
}

function SwitcherRow({
  id,
  ranked,
  selected,
  top,
  onHover,
  onChoose,
}: {
  readonly id: string;
  readonly ranked: RankedItem;
  readonly selected: boolean;
  readonly top: number;
  readonly onHover: () => void;
  readonly onChoose: () => void;
}) {
  const { t } = useTranslation('search');
  const { item, ranges } = ranked;
  const claims = item.mentions > 0 || item.unread;

  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      data-kind={item.kind}
      // The focus stays in the field: that way the arrows and typing keep working.
      onPointerDown={(event) => {
        event.preventDefault();
      }}
      onPointerMove={onHover}
      onClick={onChoose}
      className={cn(
        'absolute inset-x-0 flex cursor-pointer select-none items-center gap-3 rounded-ui px-2.5 transition-colors duration-100 ease-out',
        selected ? 'bg-surface-hover text-primary' : 'text-secondary',
      )}
      style={{ top, height: ROW_HEIGHT }}
    >
      <span
        className={cn(
          'flex size-6 shrink-0 items-center justify-center',
          item.muted && 'opacity-60',
        )}
      >
        <ItemIcon item={item} />
      </span>
      <span className={cn('flex min-w-0 flex-1 items-baseline gap-2', item.muted && 'opacity-60')}>
        <span
          className={cn(
            'min-w-0 shrink truncate text-base',
            claims ? 'font-semibold text-primary' : 'font-medium',
          )}
        >
          <Highlighted text={item.name} ranges={ranges} />
        </span>
        {item.alias !== null && item.kind !== 'group' ? (
          <span className="min-w-0 shrink-[2] truncate text-sm text-muted">{item.alias}</span>
        ) : null}
      </span>
      {item.muted ? (
        <MuteIndicator
          scope={item.kind === 'channel' ? 'channel' : 'guild'}
          id={(item.kind === 'channel' ? item.channelId : item.guildId) ?? ''}
        />
      ) : null}
      {item.context !== null ? (
        <span className="max-w-[40%] shrink-0 truncate text-xs text-muted">{item.context}</span>
      ) : item.kind === 'group' ? (
        <span className="shrink-0 text-xs text-muted">{t('switcher.kind.group')}</span>
      ) : item.kind === 'server' ? (
        <span className="shrink-0 text-xs text-muted">{t('switcher.kind.server')}</span>
      ) : null}
      {item.mentions > 0 ? (
        <CountBadge
          count={item.mentions}
          aria-label={t('switcher.mentions', { count: item.mentions })}
        />
      ) : item.unread ? (
        <span
          role="img"
          aria-label={t('switcher.unread')}
          className="size-2 shrink-0 rounded-full bg-accent-text"
        />
      ) : null}
    </div>
  );
}

/** The person, the group or the server with its face; a channel, with its sign. */
function ItemIcon({ item }: { readonly item: SwitcherItem }) {
  const conversation = useGatewayStore((state) =>
    item.kind === 'dm' || item.kind === 'group'
      ? state.privateChannels.find((channel) => channel.channelId === item.channelId)
      : undefined,
  );
  const server = useGatewayStore((state) =>
    item.kind === 'server' ? state.servers.find((s) => s.id === item.guildId) : undefined,
  );
  const friend = useGatewayStore((state) =>
    item.kind === 'friend'
      ? state.relationships.find((relationship) => relationship.user.id === item.userId)?.user
      : undefined,
  );

  if (item.kind === 'channel') {
    const Icon = item.channelType === 'voice' ? Volume2 : Hash;
    return <Icon aria-hidden="true" className="size-[18px] text-muted" />;
  }
  if (item.kind === 'server') {
    return <Avatar name={item.name} src={server?.iconUrl ?? null} size="sm" shape="square" />;
  }
  if (item.kind === 'group') {
    return <Avatar name={item.name} src={conversation?.iconUrl ?? null} size="sm" shape="square" />;
  }
  const person = item.kind === 'dm' ? conversation?.recipients[0] : friend;
  return (
    <Avatar
      name={item.name}
      src={person?.avatarUrl ?? null}
      accentColor={person?.accentColor ?? null}
      size="sm"
    />
  );
}

/** The keys and the prefixes, in one quiet line at the bottom. */
function SwitcherFooter() {
  const { t } = useTranslation('search');
  const key = (label: string): ReactNode => (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] bg-surface-hover px-1 font-sans text-2xs font-medium text-secondary">
      {label}
    </kbd>
  );
  const hint = (keys: ReactNode, label: string): ReactNode => (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      {keys}
      <span>{label}</span>
    </span>
  );
  return (
    <div className="flex shrink-0 items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5 text-xs text-muted max-sm:hidden">
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {hint(key('#'), t('switcher.prefix.channels'))}
        {hint(key('!'), t('switcher.prefix.voice'))}
        {hint(key('@'), t('switcher.prefix.people'))}
        {hint(key('*'), t('switcher.prefix.servers'))}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {hint(
          <span className="inline-flex gap-0.5">
            {key('↑')}
            {key('↓')}
          </span>,
          t('switcher.keys.choose'),
        )}
        {hint(key(t('switcher.keys.enterKey')), t('switcher.keys.go'))}
      </span>
    </div>
  );
}

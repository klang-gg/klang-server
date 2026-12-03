/**
 * The emoji picker (frimousse): search in the app's language (names and categories come
 * from that language's data), skin tone and the virtualised list. It lives in its own
 * chunk (emoji-picker.tsx loads it): nobody pays for it until they open it.
 *
 * The data comes from the app itself (vite.config.ts, `datosDeEmojis`).
 *
 * **Your servers' emojis** (docs/02, server emojis), as in Discord: on the left,
 * one tab per server with its icon, below the one for the regular emojis. The search box
 * searches the open tab; in the regular one, the matching emojis from your servers also
 * show up in a row above. If none of your servers has emojis, there are no tabs: the
 * picker is the regular one.
 */
import type { ServerEmoji, Language } from '@klang/shared';
import { Avatar, Tooltip, cn } from '@klang/ui';
import { EmojiPicker, useSkinTone, type SkinTone } from 'frimousse';
import { Smile } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { EMOJIBASE_LOCALES } from '../i18n/emojis.js';
import {
  searchEmojis,
  useMyServersEmojis,
  type PickedEmoji,
  type ServerEmojis,
} from '../lib/emojis.js';
import { readItem } from '../lib/stored-item.js';

import { CustomEmoji } from './custom-emoji.js';

const SKIN_TONE_KEY = 'klang:emojis:skin-tone';

const NO_SERVERS: readonly ServerEmojis[] = [];

function savedSkinTone(): SkinTone {
  try {
    return (readItem(localStorage, SKIN_TONE_KEY) as SkinTone | null) ?? 'none';
  } catch {
    return 'none';
  }
}

/** Remembers the chosen skin tone in this browser. */
function RememberSkinTone() {
  const [tone] = useSkinTone();
  useEffect(() => {
    try {
      localStorage.setItem(SKIN_TONE_KEY, tone);
    } catch {
      // Without storage it is forgotten on close; nothing more.
    }
  }, [tone]);
  return null;
}

/** The server emoji under the pointer or the focus, for the footer. */
interface Active {
  readonly emoji: ServerEmoji;
  readonly server: string;
}

/** A grid of server emojis, nine per row like frimousse's. */
function EmojiGrid({
  emojis,
  server,
  onSelect,
  onActive,
}: {
  // `serverName` mirrors the field that `searchEmojis` (lib/emojis.ts) adds to each result.
  readonly emojis: readonly (ServerEmoji & { readonly serverName?: string })[];
  readonly server: string;
  readonly onSelect: (emoji: ServerEmoji) => void;
  readonly onActive: (active: Active | null) => void;
}) {
  return (
    <div className="grid grid-cols-9 px-2">
      {emojis.map((emoji) => (
        <button
          key={emoji.id}
          type="button"
          aria-label={`:${emoji.name}:`}
          data-server-emoji={emoji.name}
          onClick={() => {
            onSelect(emoji);
          }}
          onPointerEnter={() => {
            onActive({ emoji, server: emoji.serverName ?? server });
          }}
          onFocus={() => {
            onActive({ emoji, server: emoji.serverName ?? server });
          }}
          className="flex size-9 items-center justify-center rounded-ui outline-none transition-[background-color,transform] duration-100 ease-out hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover active:scale-[0.94]"
        >
          <CustomEmoji id={emoji.id} name={emoji.name} animated={emoji.animated} size="picker" />
        </button>
      ))}
    </div>
  );
}

export default function LoadedEmojiPicker({
  onSelect,
  unicodeOnly = false,
}: {
  /** `keepOpen`: with Shift held down, to add several without it closing. */
  readonly onSelect: (emoji: PickedEmoji, keepOpen: boolean) => void;
  /** Without the tabs or the row of your servers' emojis (a sticker's emoji). */
  readonly unicodeOnly?: boolean;
}) {
  const { t, i18n } = useTranslation('chat');
  const language = (i18n.resolvedLanguage ?? i18n.language) as Language;
  const withShift = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const fromMyServers = useMyServersEmojis();
  const servers = unicodeOnly ? NO_SERVERS : fromMyServers;
  /** `null`: the regular emojis; otherwise, the id of the open tab's server. */
  const [tab, setStoredTab] = useState<string | null>(null);
  /** Switching tabs leaves the focus in the search box: you keep typing to search in it. */
  const setTab = (next: string | null): void => {
    setStoredTab(next);
    searchInput.current?.focus();
  };
  const [search, setSearch] = useState('');
  const [active, setActive] = useState<Active | null>(null);

  const open: ServerEmojis | undefined = servers.find((s) => s.server.id === tab);
  const q = search.trim();
  const fromServer = useMemo(
    () => (open ? (q === '' ? open.emojis : searchEmojis([open], q, 100)) : []),
    [open, q],
  );
  // In the regular tab, the matching ones from your servers: one row, at most.
  const matching = useMemo(
    () => (open === undefined && q.length >= 2 ? searchEmojis(servers, q, 9) : []),
    [open, q, servers],
  );

  const selectCustom = (emoji: ServerEmoji): void => {
    onSelect(
      { kind: 'custom', id: emoji.id, name: emoji.name, animated: emoji.animated },
      withShift.current,
    );
  };

  const withTabs = servers.length > 0;

  return (
    <div
      className={cn(
        'flex h-[min(380px,60dvh)] max-w-[calc(100vw-16px)]',
        withTabs ? 'w-[384px]' : 'w-[340px]',
      )}
      onPointerDownCapture={(event) => {
        withShift.current = event.shiftKey;
      }}
      onKeyDownCapture={(event) => {
        withShift.current = event.shiftKey;
      }}
    >
      {withTabs ? (
        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label={t('emojis.servers')}
          className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-line py-2 [scrollbar-width:none]"
        >
          <Tooltip label={t('emojis.standard')} side="left">
            <button
              type="button"
              role="tab"
              aria-selected={tab === null}
              aria-label={t('emojis.standard')}
              onClick={() => {
                setTab(null);
                setActive(null);
              }}
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-ui text-muted outline-none transition-[background-color,color] duration-150 ease-out hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover',
                tab === null && 'bg-surface-selected text-primary',
              )}
            >
              <Smile aria-hidden="true" className="size-[18px]" />
            </button>
          </Tooltip>
          <span aria-hidden="true" className="my-0.5 h-px w-5 shrink-0 bg-line" />
          {servers.map(({ server }) => (
            <Tooltip key={server.id} label={server.name} side="left">
              <button
                type="button"
                role="tab"
                aria-selected={tab === server.id}
                aria-label={server.name}
                data-emoji-tab={server.id}
                onClick={() => {
                  setTab(server.id);
                  setActive(null);
                }}
                className={cn(
                  'flex size-8 shrink-0 items-center justify-center rounded-ui outline-none transition-[background-color,opacity] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
                  tab === server.id
                    ? 'bg-surface-selected'
                    : 'opacity-70 hover:bg-surface-hover hover:opacity-100',
                )}
              >
                <Avatar name={server.name} src={server.iconUrl} shape="square" size="sm" />
              </button>
            </Tooltip>
          ))}
        </nav>
      ) : null}

      <EmojiPicker.Root
        locale={EMOJIBASE_LOCALES[language]}
        emojibaseUrl={`${import.meta.env.BASE_URL}emojibase`}
        skinTone={savedSkinTone()}
        columns={9}
        onEmojiSelect={({ emoji }) => {
          onSelect({ kind: 'unicode', emoji }, withShift.current);
        }}
        className="flex min-w-0 flex-1 flex-col"
      >
        <RememberSkinTone />
        <div className="flex shrink-0 items-center gap-1.5 p-2">
          <EmojiPicker.Search
            ref={searchInput}
            // It mounts when the chunk arrives, with the panel already open: it asks for the focus itself.
            autoFocus
            placeholder={
              open ? t('emojis.searchIn', { server: open.server.name }) : t('emojis.search')
            }
            aria-label={t('emojis.search')}
            onChange={(event) => {
              setSearch(event.target.value);
            }}
            className="h-9 min-w-0 flex-1 rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-transparent placeholder:text-muted focus:ring-accent-hover/50"
          />
          {open ? null : (
            <EmojiPicker.SkinToneSelector
              aria-label={t('emojis.skinTone')}
              className="flex size-9 shrink-0 items-center justify-center rounded-ui text-lg outline-none hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
            />
          )}
        </div>

        {open ? (
          <div
            role="tabpanel"
            aria-label={open.server.name}
            className="min-h-0 flex-1 overflow-y-auto pb-2"
          >
            <p className="px-3 pb-1 pt-0.5 text-xs font-medium text-muted">{open.server.name}</p>
            {fromServer.length === 0 ? (
              <p className="px-3 pt-6 text-center text-sm text-muted">{t('emojis.empty')}</p>
            ) : (
              <EmojiGrid
                emojis={fromServer}
                server={open.server.name}
                onSelect={selectCustom}
                onActive={setActive}
              />
            )}
          </div>
        ) : (
          <>
            {matching.length > 0 ? (
              <div className="shrink-0 border-b border-line pb-1.5" data-matching-emojis="">
                <p className="px-3 pb-1 text-xs font-medium text-muted">
                  {t('emojis.fromYourServers')}
                </p>
                <EmojiGrid
                  emojis={matching}
                  server=""
                  onSelect={selectCustom}
                  onActive={setActive}
                />
              </div>
            ) : null}
            <EmojiPicker.Viewport
              className="relative min-h-0 flex-1 outline-none"
              onPointerEnter={() => {
                setActive(null);
              }}
            >
              <EmojiPicker.Loading className="absolute inset-0 flex items-center justify-center text-sm text-muted">
                {t('emojis.loading')}
              </EmojiPicker.Loading>
              <EmojiPicker.Empty className="absolute inset-0 flex items-center justify-center text-sm text-muted">
                {matching.length > 0 ? null : t('emojis.empty')}
              </EmojiPicker.Empty>
              <EmojiPicker.List
                className="select-none pb-2"
                components={{
                  CategoryHeader: ({ category, className, ...props }) => (
                    <div
                      {...props}
                      className={cn(
                        'bg-surface-overlay px-3 pb-1 pt-2.5 text-xs font-medium text-muted',
                        className,
                      )}
                    >
                      {category.label}
                    </div>
                  ),
                  Row: ({ children, className, ...props }) => (
                    <div {...props} className={cn('scroll-my-2 px-2', className)}>
                      {children}
                    </div>
                  ),
                  Emoji: ({ emoji, className, ...props }) => (
                    <button
                      {...props}
                      className={cn(
                        'flex size-9 items-center justify-center rounded-ui text-[22px] leading-none',
                        emoji.isActive && 'bg-surface-hover',
                        className,
                      )}
                    >
                      {emoji.emoji}
                    </button>
                  ),
                }}
              />
            </EmojiPicker.Viewport>
          </>
        )}

        <footer className="flex h-10 shrink-0 items-center gap-2 border-t border-line px-3">
          {active ? (
            <>
              <CustomEmoji
                id={active.emoji.id}
                name={active.emoji.name}
                animated={active.emoji.animated}
                size="reaction"
                className="size-5"
              />
              <span className="truncate text-sm text-secondary">:{active.emoji.name}:</span>
              {active.server === '' ? null : (
                <span className="ml-auto truncate text-xs text-muted">{active.server}</span>
              )}
            </>
          ) : open ? (
            <span className="text-sm text-muted">{t('emojis.hint')}</span>
          ) : (
            <EmojiPicker.ActiveEmoji>
              {({ emoji }) =>
                emoji ? (
                  <>
                    <span className="text-xl leading-none">{emoji.emoji}</span>
                    <span className="truncate text-sm text-secondary">{emoji.label}</span>
                  </>
                ) : (
                  <span className="text-sm text-muted">{t('emojis.hint')}</span>
                )
              }
            </EmojiPicker.ActiveEmoji>
          )}
        </footer>
      </EmojiPicker.Root>
    </div>
  );
}

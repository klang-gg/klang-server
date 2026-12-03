/**
 * The sticker picker (docs/02, server stickers; docs/08), with its button in the
 * composer between the GIF one and the emoji one. Choosing one sends it, like a GIF.
 *
 * Traced from the emoji one: on the left, one tab per server with stickers (its icon), the
 * "all" one on top; the search box searches the open tab by name and by the related emoji
 * ("😂" finds the laughing ones). The stickers go in a grid of four per row and the footer
 * says which one is under the pointer or the focus, with its emoji and its server. There are
 * 30 per server at most, so the grid isn't virtualized.
 */
import { searchStickers, type Server, type ServerSticker } from '@klang/shared';
import { Avatar, Tooltip, cn } from '@klang/ui';
import { LayoutGrid, Sticker as StickerIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useMyServersStickers } from '../lib/stickers.js';

import { StickerImage } from './sticker.js';

/** A sticker with its server, for the footer and for searching it across all. */
interface StickerWithServer extends ServerSticker {
  readonly server: Server;
}

function StickerGrid({
  stickers,
  onSelect,
  onActive,
}: {
  readonly stickers: readonly StickerWithServer[];
  readonly onSelect: (sticker: StickerWithServer) => void;
  readonly onActive: (sticker: StickerWithServer | null) => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="grid grid-cols-4 gap-1 px-2">
      {stickers.map((sticker) => (
        <button
          key={sticker.id}
          type="button"
          aria-label={t('stickers.send', { name: sticker.name })}
          data-server-sticker={sticker.name}
          onClick={() => {
            onSelect(sticker);
          }}
          onPointerEnter={() => {
            onActive(sticker);
          }}
          onFocus={() => {
            onActive(sticker);
          }}
          className="flex aspect-square items-center justify-center rounded-ui p-1 outline-none transition-[background-color,transform] duration-100 ease-out hover:bg-surface-hover focus-visible:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover active:scale-[0.96]"
        >
          <StickerImage id={sticker.id} alt="" animated={sticker.animated} size="picker" />
        </button>
      ))}
    </div>
  );
}

export function StickerPicker({
  onSelect,
}: {
  readonly onSelect: (sticker: ServerSticker) => void;
}) {
  const { t } = useTranslation('chat');
  const servers = useMyServersStickers();
  /** `null`: those of all your servers; otherwise, the id of the open tab's server. */
  const [tab, setTab] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<StickerWithServer | null>(null);

  const openTab = servers.find((s) => s.server.id === tab);
  const sections = useMemo(() => {
    const fromTab = openTab ? [openTab] : servers;
    return fromTab.flatMap(({ server, stickers }) => {
      const matches = searchStickers(
        stickers.map((sticker) => ({ ...sticker, server })),
        query,
      );
      return matches.length === 0 ? [] : [{ server, stickers: matches }];
    });
  }, [openTab, servers, query]);

  if (servers.length === 0) {
    return (
      <div className="flex h-[min(380px,60dvh)] w-[340px] max-w-[calc(100vw-16px)] flex-col items-center justify-center gap-2 px-8 text-center">
        <StickerIcon aria-hidden="true" className="size-6 text-secondary" />
        <p className="text-base font-medium text-primary">{t('stickers.none')}</p>
        <p className="text-balance text-sm text-muted">{t('stickers.noneHint')}</p>
      </div>
    );
  }

  return (
    <div className="flex h-[min(380px,60dvh)] w-[384px] max-w-[calc(100vw-16px)]">
      <nav
        role="tablist"
        aria-orientation="vertical"
        aria-label={t('stickers.servers')}
        className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-line py-2 [scrollbar-width:none]"
      >
        <Tooltip label={t('stickers.everyone')} side="left">
          <button
            type="button"
            role="tab"
            aria-selected={tab === null}
            aria-label={t('stickers.everyone')}
            onClick={() => {
              setTab(null);
              setActive(null);
            }}
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-ui text-muted outline-none transition-[background-color,color] duration-150 ease-out hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover',
              tab === null && 'bg-surface-selected text-primary',
            )}
          >
            <LayoutGrid aria-hidden="true" className="size-[18px]" />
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
              data-sticker-tab={server.id}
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

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center p-2">
          <input
            // It's opened to search: focus goes straight to the field.
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            placeholder={
              openTab
                ? t('stickers.searchIn', { server: openTab.server.name })
                : t('stickers.search')
            }
            aria-label={t('stickers.search')}
            className="h-9 min-w-0 flex-1 rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-transparent placeholder:text-muted focus:ring-accent-hover/50"
          />
        </div>

        <div
          role="tabpanel"
          aria-label={openTab ? openTab.server.name : t('stickers.everyone')}
          className="min-h-0 flex-1 overflow-y-auto pb-2"
          onPointerLeave={() => {
            setActive(null);
          }}
        >
          {sections.length === 0 ? (
            <p className="px-3 pt-6 text-center text-sm text-muted">{t('stickers.empty')}</p>
          ) : (
            sections.map(({ server, stickers }) => (
              <section key={server.id} aria-label={server.name} className="pb-1.5">
                <p className="px-3 pb-1 pt-1.5 text-xs font-medium text-muted">{server.name}</p>
                <StickerGrid stickers={stickers} onSelect={onSelect} onActive={setActive} />
              </section>
            ))
          )}
        </div>

        <footer className="flex h-10 shrink-0 items-center gap-2 border-t border-line px-3">
          {active ? (
            <>
              <span aria-hidden="true" className="text-lg leading-none">
                {active.emoji}
              </span>
              <span className="truncate text-sm text-secondary">{active.name}</span>
              <span className="ml-auto truncate text-xs text-muted">{active.server.name}</span>
            </>
          ) : (
            <span className="text-sm text-muted">{t('stickers.hint')}</span>
          )}
        </footer>
      </div>
    </div>
  );
}

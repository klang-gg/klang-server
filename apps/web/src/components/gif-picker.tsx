/**
 * The GIF picker (KLIPY): what's trending when it opens, and whatever is searched while
 * typing. Picking one sends it, as in any chat.
 *
 * The thumbnails are the small MP4 (with its still image while it arrives); what gets
 * sent is the medium-size MP4.
 *
 * Favorite GIFs (docs/00): each GIF has a heart in its top right corner, which shows up
 * on hover or with focus (and always on a touch screen, which has no "hover"), and the
 * heart next to the search box shows the favorites, newest to oldest. Saving and removing
 * is instant (lib/gifs.ts).
 */
import { ErrorCode, MAX_FAVORITE_GIFS, type Gif, type FavoriteGif } from '@klang/shared';
import { IconButton, cn } from '@klang/ui';
import { Heart } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { toFavoriteGif, useToggleFavoriteGif, useGifs, useFavoriteGifs } from '../lib/gifs.js';

/**
 * A thumbnail: the still image (a few KB) right away, and the clip only when it is in
 * view. Loading the 24 clips at once was several MB to show six.
 */
function Thumbnail({
  preview,
  poster,
  onBroken,
}: {
  readonly preview: string;
  readonly poster: string;
  readonly onBroken?: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry?.isIntersecting ?? false);
    });
    observer.observe(video);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (visible && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      void video.play().catch(() => {
        // Without autoplay the still image stays.
      });
    } else {
      video.pause();
    }
  }, [visible]);

  return (
    <video
      ref={ref}
      src={visible ? preview : undefined}
      poster={poster}
      muted
      loop
      playsInline
      preload="none"
      aria-hidden="true"
      onError={onBroken}
      className="size-full object-cover"
    />
  );
}

/** How long to wait after typing stops before searching. */
const DEBOUNCE_MS = 300;

/** What it takes to send a GIF: the clip and its dimensions. */
type GifToSend = Pick<Gif, 'url' | 'width' | 'height'>;

/**
 * The save heart. It shows up on hovering the GIF or reaching it with the keyboard; on a
 * touch screen, always. Filled if it is already saved: shape, not just colour.
 */
function HeartButton({
  saved,
  always = false,
  onToggle,
}: {
  readonly saved: boolean;
  /** Visible even without hovering (a favorite that no longer loads). */
  readonly always?: boolean;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  return (
    // The wrapper is what appears: the button has its own transitions, and they would
    // override the appearing ones (theme.css, `.revealable`).
    <span
      className={cn(
        'absolute right-1 top-1',
        !always &&
          'revealable [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:scale-100 [@media(hover:none)]:opacity-100',
      )}
    >
      <IconButton
        label={saved ? t('gifs.removeFromSaved') : t('common:actions.save')}
        active={saved}
        size="xs"
        tooltip={false}
        animation={false}
        onClick={onToggle}
        className="rounded-full bg-surface-overlay/90 text-primary shadow-raised hover:bg-surface-overlay"
      >
        <Heart aria-hidden="true" fill={saved ? 'currentColor' : 'none'} />
      </IconButton>
    </span>
  );
}

/** A GIF in the list: clicking it sends it; its heart saves or removes it. */
function Tile({
  gif,
  saved,
  warnIfBroken = false,
  onSelect,
  onToggle,
}: {
  readonly gif: FavoriteGif;
  readonly saved: boolean;
  /**
   * Only in the favorites: one that no longer loads says so and can be removed. One from
   * the search was just handed out by KLIPY, and if its clip fails, its still image stays.
   */
  readonly warnIfBroken?: boolean;
  readonly onSelect: (gif: GifToSend) => void;
  readonly onToggle: (gif: FavoriteGif, save: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  const [broken, setBroken] = useState(false);

  return (
    <li className="reveal relative mb-1.5 break-inside-avoid">
      {broken ? (
        // A favorite that is no longer on KLIPY: it says so, and it can be removed.
        <div
          className="flex w-full items-center justify-center rounded-ui bg-surface-ground px-3 text-center text-xs text-muted"
          style={{ aspectRatio: `${String(gif.width)} / ${String(gif.height)}` }}
        >
          {t('gifs.noLongerLoads')}
        </div>
      ) : (
        <button
          type="button"
          aria-label={
            gif.title === '' ? t('gifs.sendThis') : t('gifs.sendTitle', { title: gif.title })
          }
          onClick={() => {
            onSelect(gif);
          }}
          className="block w-full overflow-hidden rounded-ui bg-surface-hover outline-none transition-transform duration-150 ease-out hover:brightness-110 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover"
          style={{ aspectRatio: `${String(gif.width)} / ${String(gif.height)}` }}
        >
          <Thumbnail
            preview={gif.preview}
            poster={gif.poster}
            {...(warnIfBroken
              ? {
                  onBroken: () => {
                    setBroken(true);
                  },
                }
              : {})}
          />
        </button>
      )}
      <HeartButton
        saved={saved}
        always={broken}
        onToggle={() => {
          onToggle(gif, !saved);
        }}
      />
    </li>
  );
}

function Placeholders() {
  return (
    <div className="columns-2 gap-1.5">
      {Array.from({ length: 8 }, (_, index) => (
        <div
          key={index}
          className="mb-1.5 animate-pulse rounded-ui bg-surface-hover"
          style={{ height: index % 3 === 0 ? 140 : 100 }}
        />
      ))}
    </div>
  );
}

function Notice({ children }: { readonly children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted">
      {children}
    </div>
  );
}

export function GifPicker({ onSelect }: { readonly onSelect: (gif: GifToSend) => void }) {
  const { t } = useTranslation('chat');
  const [typed, setTyped] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [view, setView] = useState<'search' | 'favorites'>('search');
  const query = useGifs(searchQuery, view === 'search');
  const favorites = useFavoriteGifs(true);
  const toggle = useToggleFavoriteGif();
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timeout = setTimeout(() => {
      setSearchQuery(typed.trim());
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timeout);
    };
  }, [typed]);

  // Getting close to the end asks for the next page.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    const end = endRef.current;
    if (!end || !hasNextPage || view !== 'search') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: '200px' },
    );
    observer.observe(end);
    return () => {
      observer.disconnect();
    };
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, view]);

  const gifs = query.data?.pages.flatMap((page) => page.gifs) ?? [];
  const unavailable = query.error instanceof ApiRequestError && query.error.status === 503;
  const favoriteIds = new Set((favorites.data ?? []).map((gif) => gif.id));
  const full =
    toggle.error instanceof ApiRequestError && toggle.error.code === ErrorCode.GIF_FAVORITES_FULL;

  const onToggle = (gif: FavoriteGif, save: boolean): void => {
    toggle.mutate({ gif, save });
  };

  return (
    <div className="flex h-[min(420px,60dvh)] w-[360px] max-w-[calc(100vw-16px)] flex-col">
      <div className="flex shrink-0 items-center gap-1.5 p-2">
        <input
          // It opens to search: the focus goes straight to the field.
          autoFocus
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            // Typing is searching: if the favorites were showing, it goes back to the search.
            setView('search');
          }}
          placeholder={t('gifs.placeholder')}
          aria-label={t('gifs.search')}
          className="h-9 min-w-0 flex-1 rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-transparent placeholder:text-muted focus:ring-accent-hover/50"
        />
        <IconButton
          label={t('gifs.saved')}
          active={view === 'favorites'}
          animation={false}
          onClick={() => {
            setView((current) => (current === 'favorites' ? 'search' : 'favorites'));
          }}
        >
          <Heart aria-hidden="true" fill={view === 'favorites' ? 'currentColor' : 'none'} />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {view === 'favorites' ? (
          favorites.isError ? (
            <Notice>{t('gifs.savedError')}</Notice>
          ) : favorites.isPending ? (
            <Placeholders />
          ) : favorites.data.length === 0 ? (
            <Notice>
              <Heart aria-hidden="true" className="size-6 text-secondary" />
              <p className="text-balance">{t('gifs.savedEmpty')}</p>
            </Notice>
          ) : (
            <ul aria-label={t('gifs.saved')} className="columns-2 gap-1.5">
              {favorites.data.map((gif) => (
                <Tile
                  key={gif.id}
                  gif={gif}
                  saved
                  warnIfBroken
                  onSelect={onSelect}
                  onToggle={onToggle}
                />
              ))}
            </ul>
          )
        ) : unavailable ? (
          <Notice>{t('gifs.unavailable')}</Notice>
        ) : query.isError ? (
          <Notice>{t('gifs.error')}</Notice>
        ) : query.isPending ? (
          <Placeholders />
        ) : gifs.length === 0 ? (
          <Notice>{t('gifs.empty')}</Notice>
        ) : (
          <ul aria-label={t('gifs.list')} className="columns-2 gap-1.5">
            {gifs.map((gif) => (
              <Tile
                key={gif.id}
                gif={toFavoriteGif(gif)}
                saved={favoriteIds.has(gif.id)}
                onSelect={onSelect}
                onToggle={onToggle}
              />
            ))}
          </ul>
        )}
        <div ref={endRef} aria-hidden="true" className="h-px" />
      </div>

      <footer className="flex h-8 shrink-0 items-center justify-end gap-3 border-t border-line px-3 text-xs text-muted">
        {full ? (
          <p role="status" className="mr-auto truncate text-secondary">
            {t('gifs.savedFull', { count: MAX_FAVORITE_GIFS })}
          </p>
        ) : null}
        {t('gifs.poweredByKlipy')}
      </footer>
    </div>
  );
}

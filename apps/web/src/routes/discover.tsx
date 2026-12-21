import { useGatewayStore } from '@klang/client/gateway-store';
import type { DiscoverySort } from '@klang/shared';
import { Button, Input, cn } from '@klang/ui';
import { X } from '@klang/ui/icons';
import { Navigate, useNavigate, useRouter } from '@tanstack/react-router';
import { Compass, Search } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { CategoryChips, DiscoveryCard, DiscoveryCardSkeleton } from '../components/discovery.js';
import {
  rememberJoinIntent,
  takeJoinIntent,
  useDiscovery,
  useDiscoveryJoinError,
  useJoinFromDiscovery,
} from '../lib/discovery.js';
import { useDiscoveryOn } from '../lib/instance.js';
import { useCurrentUser } from '../lib/session.js';
import { discoverRoute } from '../router.js';

/** How long to wait after the last keystroke before searching. */
const TYPING_DELAY_MS = 300;

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,272px),1fr))] gap-4';

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** "Most members" or "Most active": two buttons in a well, the chosen one lit. */
function SortToggle({ value }: { readonly value: DiscoverySort }) {
  const { t } = useTranslation('discovery');
  const navigate = useNavigate({ from: '/discover' });
  return (
    <div
      role="radiogroup"
      aria-label={t('sort.label')}
      className="flex h-10 shrink-0 items-center gap-0.5 rounded-ui bg-surface-ground p-1 ring-1 ring-inset ring-line"
    >
      {(['members', 'activity'] as const).map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => {
            void navigate({
              search: (prev) => ({ ...prev, sort: option === 'members' ? undefined : option }),
              replace: true,
            });
          }}
          className={cn(
            'h-8 rounded-[6px] px-3 text-sm font-medium outline-none transition-[background-color,color] duration-150 ease-out',
            'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover',
            value === option
              ? 'bg-surface-raised text-primary shadow-raised'
              : 'text-secondary hover:text-primary',
          )}
        >
          {t(`sort.${option}`)}
        </button>
      ))}
    </div>
  );
}

/**
 * The search box: writes to the URL (`?q=`) when you stop typing, so the search can be
 * linked and the back button undoes it. What's typed lives here in the meantime.
 */
function SearchBox({ value }: { readonly value: string }) {
  const { t } = useTranslation('discovery');
  const navigate = useNavigate({ from: '/discover' });
  const [text, setText] = useState(value);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const search = (next: string, immediately = false): void => {
    setText(next);
    if (debounce.current) clearTimeout(debounce.current);
    const go = (): void => {
      const q = next.trim();
      void navigate({
        search: (prev) => ({ ...prev, q: q === '' ? undefined : q }),
        replace: true,
      });
    };
    if (immediately) go();
    else debounce.current = setTimeout(go, TYPING_DELAY_MS);
  };

  return (
    <div role="search" className="relative min-w-0 flex-1 basis-60">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted"
      />
      <Input
        type="search"
        aria-label={t('search.label')}
        placeholder={t('search.placeholder')}
        value={text}
        maxLength={100}
        enterKeyHint="search"
        className="pl-9 pr-9 [&::-webkit-search-cancel-button]:hidden"
        onChange={(event) => {
          search(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') search(text, true);
          if (event.key === 'Escape' && text !== '') {
            event.preventDefault();
            search('', true);
          }
        }}
      />
      {text === '' ? null : (
        <button
          type="button"
          aria-label={t('search.clear')}
          onClick={() => {
            search('', true);
          }}
          className="absolute right-2 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-full text-muted outline-none hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * Discovery (`/discover`, docs/00): servers you join without an invite. It's shown with a
 * session (in the panel, with the categories in the frame's column) and without one (full
 * screen, with the categories as chips).
 *
 * Joining with a session puts you in the server and takes you inside. Without a session it
 * leads to sign-in, remembering which server in this tab (lib/discovery.ts); on coming back,
 * it joins that one only. A `?join=<id>` in the address joins nothing by itself (docs/09,
 * one-click join): it only puts that server's card first, with its "Join".
 */
/** Discovery is optional in a self-hosted install (docs/14): off, its address leads home. */
export function Discover() {
  const discoveryOn = useDiscoveryOn();
  if (!discoveryOn) return <Navigate to="/messages" replace />;
  return <DiscoverPage />;
}

function DiscoverPage() {
  const { t } = useTranslation('discovery');
  const params = discoverRoute.useSearch();
  const navigate = useNavigate({ from: '/discover' });
  const router = useRouter();
  const { data: user } = useCurrentUser();
  const signedIn = Boolean(user);
  const servers = useDiscovery(params);
  const join = useJoinFromDiscovery();
  const whyNot = useDiscoveryJoinError();
  const myServers = useGatewayStore((state) => state.servers);
  const [failures, setFailures] = useState<Readonly<Record<string, string>>>({});
  // "See all" clears the search from outside the search box: this way it starts empty again.
  const [resets, setResets] = useState(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const joinServer = (guildId: string): void => {
    if (!signedIn) {
      // To sign-in, and back here with the chosen server: remembered in this tab, which is
      // what joins it, and in the address, which only shows its card if storage is blocked.
      // The way back is written by the router, which knows how to keep a snowflake in the
      // query without it turning into a number.
      rememberJoinIntent(guildId);
      const back = router.buildLocation({ to: '/discover', search: { join: guildId } });
      void navigate({ to: '/auth/login', search: { redirect: back.href } });
      return;
    }
    // A new attempt clears the previous one's failure.
    setFailures((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([id]) => id !== guildId)),
    );
    join.mutate(guildId, {
      onSuccess: (server) => {
        void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
      },
      onError: (error) => {
        setFailures((prev) => ({ ...prev, [guildId]: whyNot(error) }));
      },
    });
  };

  // Coming back from signing in or up: it joins the server chosen before in this tab. It's
  // an action, not derived state: it runs once, and the URL drops the `join` when it starts.
  // What the address says alone isn't a choice (anyone can write a link): it's not joined.
  const launched = useRef<string | null>(null);
  useEffect(() => {
    if (!signedIn || launched.current !== null) return;
    const chosen = takeJoinIntent();
    if (chosen === null) return;
    launched.current = chosen;
    void navigate({ search: (prev) => ({ ...prev, join: undefined }), replace: true });
    join.mutate(chosen, {
      onSuccess: (server) => {
        void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
      },
    });
  }, [signedIn, navigate, join]);

  // On reaching the bottom, the next page; the "Load more" button stays for the keyboard.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = servers;
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !hasNextPage) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: '400px' },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const noFilters = params.q === undefined && params.category === undefined;
  const featured = servers.data?.pages[0]?.featured ?? [];
  const list = servers.data?.pages.flatMap((p) => p.guilds) ?? [];
  // The server of a `?join=` link, first and with its "Join", if it's among those loaded.
  const linked =
    params.join === undefined
      ? undefined
      : [...featured, ...list].find((server) => server.id === params.join);
  const title =
    params.q !== undefined
      ? t('sections.results', { search: params.q })
      : params.category !== undefined
        ? t(`categories.${params.category}`)
        : t('sections.everyone');

  const card = (server: (typeof list)[number], large = false) => (
    <DiscoveryCard
      key={server.id}
      large={large}
      server={server}
      signedIn={signedIn}
      joined={myServers.some((s) => s.id === server.id)}
      joining={join.isPending && join.variables === server.id}
      error={failures[server.id] ?? null}
      onJoin={() => {
        joinServer(server.id);
      }}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {signedIn ? (
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-4">
          <Compass aria-hidden="true" className="size-5 text-muted" />
          <h1 className="text-lg font-semibold">{t('title')}</h1>
        </header>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-8 px-4 py-6 md:px-8 md:py-8">
          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-1.5">
              {signedIn ? (
                <p className="text-2xl font-semibold [text-wrap:balance]">{t('landing.title')}</p>
              ) : (
                <h1 className="text-3xl font-semibold [text-wrap:balance]">{t('landing.title')}</h1>
              )}
              <p className="text-base text-secondary [text-wrap:pretty]">{t('landing.text')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <SearchBox key={resets} value={params.q ?? ''} />
              <SortToggle value={params.sort ?? 'members'} />
            </div>
            {/* With a session, the categories are in the frame's column; on mobile and
                without a session there's no column, and they go here. */}
            <CategoryChips
              selected={params.category}
              className={signedIn ? 'md:hidden' : undefined}
            />
          </div>

          {join.isError && join.variables === launched.current ? (
            <p
              role="alert"
              className="rounded-card bg-surface-raised px-4 py-3 text-sm text-danger-text shadow-raised"
            >
              {whyNot(join.error)}
            </p>
          ) : join.isPending && join.variables === launched.current ? (
            <p role="status" className="text-sm text-secondary">
              {t('joiningServer')}
            </p>
          ) : null}

          {servers.isPending ? (
            <div aria-label={t('loading')} aria-busy="true" className={GRID}>
              {Array.from({ length: 6 }, (_, i) => (
                <DiscoveryCardSkeleton key={i} />
              ))}
            </div>
          ) : servers.isError ? (
            <div className="flex flex-col items-center gap-3 py-16 text-center">
              <p className="text-lg font-semibold">{t('error.title')}</p>
              <p className="text-base text-secondary">{t('error.text')}</p>
              <Button
                variant="secondary"
                onClick={() => {
                  void servers.refetch();
                }}
              >
                {t('error.retry')}
              </Button>
            </div>
          ) : (
            <>
              {linked ? <div className="grid gap-4">{card(linked, true)}</div> : null}

              {noFilters && featured.length > 0 ? (
                <Section title={t('sections.featured')}>
                  {/* Large: a single one takes the full width; two or more, two by two. */}
                  <div className={cn('grid gap-4', featured.length > 1 && 'xl:grid-cols-2')}>
                    {featured.map((server) => card(server, true))}
                  </div>
                </Section>
              ) : null}

              {list.length === 0 ? (
                noFilters && featured.length > 0 ? null : (
                  <div className="flex flex-col items-center gap-3 py-16 text-center">
                    <span className="flex size-12 items-center justify-center rounded-card bg-surface-raised text-muted shadow-raised">
                      <Compass aria-hidden="true" className="size-6" />
                    </span>
                    <p className="text-lg font-semibold">
                      {noFilters ? t('empty.noneTitle') : t('empty.title')}
                    </p>
                    <p className="max-w-sm text-base text-secondary [text-wrap:pretty]">
                      {noFilters ? t('empty.noneText') : t('empty.text')}
                    </p>
                    {noFilters ? null : (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setResets((n) => n + 1);
                          void navigate({ search: {}, replace: true });
                        }}
                      >
                        {t('empty.seeAll')}
                      </Button>
                    )}
                  </div>
                )
              ) : (
                <Section title={title}>
                  <div
                    className={cn(
                      GRID,
                      // While another filter's results arrive, the previous ones dim a bit.
                      servers.isPlaceholderData && 'opacity-60 transition-opacity duration-150',
                    )}
                  >
                    {list.map((server) => card(server))}
                  </div>
                </Section>
              )}

              {hasNextPage ? (
                <div ref={sentinel} className="flex justify-center">
                  <Button
                    variant="ghost"
                    disabled={isFetchingNextPage}
                    onClick={() => {
                      void fetchNextPage();
                    }}
                  >
                    {isFetchingNextPage ? t('loading') : t('loadMore')}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The pieces of Discovery (docs/00, docs/08): a server's card, the frame's category column and
 * the page's category chips (mobile and signed out).
 *
 * No accent on the cards: in a grid of twenty, twenty violet buttons say nothing (docs/08, "if
 * a screen has two violet buttons, one is wrong"). Featured is a quiet mark, with
 * light and an icon, because it's not an action and it doesn't claim anything from you.
 */
import { DISCOVERY_CATEGORIES, type DiscoveryCategory, type DiscoveryServer } from '@klang/shared';
import { Avatar, Button, IconButton, Skeleton, cn, personColor } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Link, useMatchRoute, useSearch } from '@tanstack/react-router';
import {
  Clapperboard,
  Compass,
  Cpu,
  Flag,
  Gamepad2,
  GraduationCap,
  Music,
  Palette,
  Sparkles,
  Star,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { startReport } from '../lib/platform-moderation.js';

import { BrandMark } from './auth-card.js';
import { BannerImage } from './banner.js';

export const CATEGORY_ICONS: Record<DiscoveryCategory, LucideIcon> = {
  gaming: Gamepad2,
  music: Music,
  entertainment: Clapperboard,
  tech: Cpu,
  study: GraduationCap,
  anime: Sparkles,
  art: Palette,
  community: Users,
};

/** The server's colour strip, the same as an invite's (docs/08). */
function stripBackground(name: string): string {
  const base = personColor(name, null);
  return `linear-gradient(135deg, color-mix(in oklch, ${base} 85%, white), color-mix(in oklch, ${base} 75%, black))`;
}

function Stat({ dot, children }: { readonly dot: string; readonly children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', dot)} />
      <span data-tabular className="truncate">
        {children}
      </span>
    </span>
  );
}

/**
 * A Discovery server: banner (or its colour strip), icon, name, description, tags, online and
 * members, and "Join" (or "Joined", which takes you in). They all measure the same —the
 * description always takes three lines— so the grid doesn't wobble.
 *
 * `large` is the featured ones': wide, the banner on the left and the rest next to it, so the
 * house's server doesn't look like one more in the grid.
 */
export function DiscoveryCard({
  server,
  joined,
  joining,
  error,
  signedIn,
  onJoin,
  large = false,
}: {
  readonly large?: boolean;
  readonly server: DiscoveryServer;
  readonly joined: boolean;
  readonly joining: boolean;
  readonly error: string | null;
  readonly signedIn: boolean;
  readonly onJoin: () => void;
}) {
  const { t } = useTranslation('discovery');
  const Icon = CATEGORY_ICONS[server.category];
  // What's in Discovery can be reported without being in it (docs/00). In the large one it
  // goes in the icon's row, next to "Featured": over the banner it clashed with the badge.
  const reportButton = (className: string) => (
    <IconButton
      label={t('card.report', { name: server.name })}
      size="sm"
      tooltip="left"
      className={cn('revealable', className)}
      onClick={() => {
        startReport({ targetType: 'guild', guildId: server.id, name: server.name });
      }}
    >
      <Flag aria-hidden="true" />
    </IconButton>
  );

  return (
    <article
      aria-label={server.name}
      data-discovery-card={server.id}
      // Twenty animated banners and icons at once, no: they move on hover (docs/08).
      data-animates-images
      className={cn(
        'reveal relative flex flex-col overflow-hidden rounded-card bg-surface-raised shadow-raised',
        large && 'md:flex-row',
      )}
    >
      <div
        className={cn(
          'relative aspect-[16/6] shrink-0 overflow-hidden',
          large && 'md:aspect-auto md:min-h-[232px] md:w-[46%]',
        )}
        style={{ backgroundImage: stripBackground(server.name) }}
      >
        {server.bannerUrl === null ? null : (
          <BannerImage src={server.bannerUrl} animate="on-hover" />
        )}
      </div>
      {signedIn && !large
        ? reportButton(
            'absolute right-2 top-2 bg-black/45 text-white hover:bg-black/60 hover:text-white',
          )
        : null}

      <div
        className={cn('flex min-w-0 flex-1 flex-col gap-3 px-4 pb-4', large && 'md:px-6 md:py-5')}
      >
        {/* `relative` to sit above the banner, which is too and would be painted in front. */}
        <div
          className={cn(
            'relative -mt-6 flex items-end justify-between gap-2',
            large && 'md:mt-0 md:items-center',
          )}
        >
          <span className={cn('rounded-[16px] bg-surface-raised p-1', large && 'md:p-0')}>
            <Avatar
              name={server.name}
              src={server.iconUrl}
              shape="square"
              size="lg"
              className="size-12 rounded-[12px] text-lg"
            />
          </span>
          <div className="mb-0.5 flex items-center gap-1.5">
            {server.featured ? (
              <span
                data-still-icons
                className="flex items-center gap-1 rounded-full bg-surface-hover px-2 py-0.5 text-xs font-medium text-secondary"
              >
                <Star aria-hidden="true" className="size-3" />
                {t('card.featured')}
              </span>
            ) : null}
            {signedIn && large ? reportButton('') : null}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <h3
            className={cn('truncate text-lg font-semibold', large && 'md:text-xl')}
            title={server.name}
          >
            {server.name}
          </h3>
          <p className="line-clamp-3 h-[54px] whitespace-pre-line text-sm text-secondary">
            {server.description}
          </p>
        </div>

        <ul aria-label={t('card.tags')} className="flex h-5 flex-wrap gap-1.5 overflow-hidden">
          <li
            data-still-icons
            className="flex h-5 items-center gap-1 rounded-full bg-surface-hover px-2 text-xs text-secondary"
          >
            <Icon aria-hidden="true" className="size-3" />
            {t(`categories.${server.category}`)}
          </li>
          {server.tags.map((tag) => (
            <li
              key={tag}
              className="flex h-5 items-center rounded-full px-2 text-xs text-muted ring-1 ring-inset ring-line"
            >
              {tag}
            </li>
          ))}
        </ul>

        {/* The numbers and, below, the full-width button: in a grid card they don't fit on
            one line in German or Russian, and a button that wraps depending on the language
            leaves the grid uneven. In the large one they do fit, and go side by side. */}
        <div
          className={cn('mt-auto flex flex-col gap-3 pt-1', large && 'md:flex-row md:items-center')}
        >
          <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-secondary">
            {error === null ? (
              <>
                <Stat dot="bg-online">{t('card.online', { count: server.onlineCount })}</Stat>
                <Stat dot="bg-muted">{t('card.members', { count: server.memberCount })}</Stat>
              </>
            ) : (
              <span role="alert" className="min-w-0 flex-1 text-danger-text">
                {error}
              </span>
            )}
          </div>
          <div className={cn('*:w-full', large && 'md:ml-auto md:*:w-auto')}>
            {joined ? (
              <Button asChild variant="secondary" size="sm">
                <Link
                  to="/servers/$guildId"
                  params={{ guildId: server.id }}
                  aria-label={t('card.goTo', { name: server.name })}
                >
                  <span data-still-icons className="contents">
                    <Check aria-hidden="true" />
                  </span>
                  {t('card.joined')}
                </Link>
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={joining}
                aria-label={t('card.joinServer', { name: server.name })}
                onClick={onJoin}
              >
                {joining ? t('card.joining') : t('card.join')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

/** The same as a card while it loads, of the same height. */
export function DiscoveryCardSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="flex flex-col overflow-hidden rounded-card bg-surface-raised shadow-raised"
    >
      <Skeleton className="aspect-[16/6] w-full rounded-none" />
      <div className="flex flex-col gap-3 px-4 pb-4">
        <Skeleton className="-mt-6 size-14 rounded-[16px]" />
        <Skeleton className="h-5 w-40" />
        <div className="flex h-[54px] flex-col gap-2">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-4/5" />
        </div>
        <Skeleton className="h-5 w-24 rounded-full" />
        <div className="flex flex-col gap-3 pt-1">
          <Skeleton className="my-1 h-3 w-36" />
          <Skeleton className="h-8 w-full" />
        </div>
      </div>
    </div>
  );
}

const ROW =
  'flex h-11 items-center gap-3 rounded-ui px-2 outline-none transition-[background-color,color] duration-150 ease-out ' +
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover';
const ROW_ACTIVE = 'bg-surface-selected text-primary';
const ROW_IDLE = 'text-secondary hover:bg-surface-raised hover:text-primary';

/**
 * The frame's column in Discovery: the categories, like the conversation list in your
 * messages. The chosen one, with light and without accent (docs/08). It goes in the URL, so a
 * category can be linked and the back button returns to the previous one.
 */
export function DiscoverySidebar() {
  const { t } = useTranslation('discovery');
  const matchRoute = useMatchRoute();
  const search = useSearch({ strict: false });
  const selected = matchRoute({ to: '/discover' }) === false ? undefined : search.category;

  const row = (category: DiscoveryCategory | undefined, Icon: LucideIcon, name: string) => {
    const active = selected === category;
    return (
      <Link
        key={category ?? 'all'}
        to="/discover"
        search={(previous) => ({ ...previous, category })}
        aria-current={active ? 'page' : undefined}
        className={`${ROW} ${active ? ROW_ACTIVE : ROW_IDLE}`}
      >
        <span className="flex size-8 items-center justify-center">
          <Icon aria-hidden="true" className="size-[18px]" />
        </span>
        <span className="flex-1 truncate text-base font-medium">{name}</span>
      </Link>
    );
  };

  return (
    <div className="flex w-full shrink-0 flex-col md:w-sidebar">
      <header className="flex h-14 shrink-0 items-center px-4">
        <p className="text-lg font-semibold tracking-tight">{t('title')}</p>
      </header>
      <nav aria-label={t('categories.title')} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div className="flex flex-col gap-0.5">
          {row(undefined, Compass, t('categories.all'))}
          <p className="px-2 pb-1 pt-4 text-xs font-medium text-muted">{t('categories.title')}</p>
          {DISCOVERY_CATEGORIES.map((category) =>
            row(category, CATEGORY_ICONS[category], t(`categories.${category}`)),
          )}
        </div>
      </nav>
    </div>
  );
}

/** The categories as chips, in a scrolling row: where the column isn't. */
export function CategoryChips({
  selected,
  className,
}: {
  readonly selected: DiscoveryCategory | undefined;
  readonly className?: string | undefined;
}) {
  const { t } = useTranslation('discovery');
  const chip = (category: DiscoveryCategory | undefined, name: string) => {
    const active = selected === category;
    return (
      <Link
        key={category ?? 'all'}
        to="/discover"
        search={(previous) => ({ ...previous, category })}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'flex h-8 shrink-0 items-center rounded-full px-3 text-sm font-medium outline-none transition-[background-color,color] duration-150 ease-out',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
          active
            ? 'bg-surface-selected text-primary ring-1 ring-inset ring-line-strong'
            : 'bg-surface-raised text-secondary hover:bg-surface-hover hover:text-primary',
        )}
      >
        {name}
      </Link>
    );
  };
  return (
    <nav
      aria-label={t('categories.title')}
      className={cn('-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]', className)}
    >
      {chip(undefined, t('categories.all'))}
      {DISCOVERY_CATEGORIES.map((category) => chip(category, t(`categories.${category}`)))}
    </nav>
  );
}

/** The top of Discovery when signed out: the brand, which leads to the landing, and sign in or create the account. */
export function SignedOutHeader() {
  const { t } = useTranslation('discovery');
  // On signing in or signing up, back to Discovery.
  const back = { redirect: '/discover' };
  return (
    <header className="flex h-16 shrink-0 items-center gap-3 px-4 md:px-6">
      <Link
        to="/"
        className="flex items-center gap-2.5 rounded-ui outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
      >
        <BrandMark className="size-8 rounded-[10px] [&_svg]:size-4" />
        <span className="text-lg font-semibold tracking-tight">Klang</span>
      </Link>
      <div className="ml-auto flex items-center gap-2">
        <Button asChild variant="ghost" size="sm">
          <Link to="/auth/login" search={back}>
            {t('signedOut.connect')}
          </Link>
        </Button>
        <Button asChild size="sm">
          <Link to="/auth/register" search={back}>
            {t('signedOut.signUp')}
          </Link>
        </Button>
      </div>
    </header>
  );
}

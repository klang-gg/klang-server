/**
 * What each person is playing, in the interface (docs/08, game activity): the line under the
 * name in lists, the profile's block and your card's bar.
 *
 * The game's tile carries its IGDB cover if it has one (docs/08, game activity): in your
 * card's bar, in the profile and in Settings › Games. Without a cover, or if it doesn't load,
 * the filled gamepad (`FilledGamepad`) in the same slot. In list rows, always the small
 * gamepad: at 12 px a cover can't be made out, and it would be dozens of images per list.
 * It's a status icon, so it doesn't move (`data-still-icons`). No accent: playing
 * something isn't an action and doesn't claim anything from you.
 *
 * Each piece subscribes to **one** person's game (`useActivity`): someone opening a game
 * repaints their line and nothing else.
 */
import { useActivity, useCustomStatus, useGatewayStore } from '@klang/client/gateway-store';
import { Permission, isSameGame, coverUrl, type Activity, type RecentGame } from '@klang/shared';
import { IconButton, Skeleton, cn } from '@klang/ui';
import { MonitorUp } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { useNow, usePlayingSince, useLocalGame, useRecentGames, useMyGame } from '../lib/games.js';
import { requestGameWindow } from '../lib/screen-source.js';
import { can } from '../lib/servers.js';
import { startScreenShare, useVoice } from '../lib/voice.js';

import { CustomStatusLine } from './custom-status.js';

/**
 * Lucide's gamepad (`gamepad-2`), filled: the one of someone who's playing weighs more than
 * the outlined one left for what's empty (a profile with no activity). The D-pad and the
 * buttons are cut out with a mask, so they show over any background.
 */
export function FilledGamepad({ className }: { readonly className?: string | undefined }) {
  const maskId = useId();
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('shrink-0', className)}>
      <mask id={maskId}>
        <path
          fill="white"
          stroke="white"
          strokeWidth="2"
          strokeLinejoin="round"
          d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z"
        />
        <path stroke="black" strokeWidth="2" strokeLinecap="round" d="M6 11h4M8 9v4" />
        <circle fill="black" cx="15" cy="12" r="1.25" />
        <circle fill="black" cx="17.5" cy="9.5" r="1.25" />
      </mask>
      <rect width="24" height="24" fill="currentColor" mask={`url(#${maskId})`} />
    </svg>
  );
}

const SIZES = {
  /** Your card's bar. */
  sm: { box: 'size-8 rounded-ui', icon: 'size-4', image: 'thumb' },
  /** Settings › Games. */
  md: { box: 'size-10 rounded-card', icon: 'size-5', image: 'thumb' },
  /** The profile: 48 px, which on a density-2 screen ask for more than `thumb`'s 90. */
  lg: { box: 'size-12 rounded-card', icon: 'size-6', image: 'thumb_2x' },
} as const;

/**
 * A game's square tile: its cover (centre-cropped by IGDB, `t_thumb`) or, without one, the
 * gamepad. The slot is always the same: while the cover loads the empty tile shows, and it
 * appears with a fade; if it fails, the gamepad shows, with no broken icon or jump. The
 * border goes over the image, like on avatars.
 */
export function GameTile({
  cover,
  size = 'sm',
  className,
}: {
  readonly cover?: string | null | undefined;
  readonly size?: keyof typeof SIZES;
  readonly className?: string | undefined;
}) {
  const measures = SIZES[size];
  // By cover id: if the game changes, it waits for the new one again.
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shownCover = cover != null && cover !== failed ? cover : null;

  return (
    <span
      aria-hidden="true"
      data-still-icons
      data-game-tile={shownCover ? 'cover' : 'gamepad'}
      className={cn(
        'relative flex shrink-0 items-center justify-center overflow-hidden bg-surface-hover text-secondary',
        measures.box,
        className,
      )}
    >
      {shownCover ? (
        <img
          src={coverUrl(shownCover, measures.image)}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => {
            setLoaded(shownCover);
          }}
          onError={() => {
            setFailed(shownCover);
          }}
          className={cn(
            'size-full object-cover opacity-0 transition-opacity duration-200 ease-out',
            loaded === shownCover && 'opacity-100',
          )}
        />
      ) : (
        <FilledGamepad className={measures.icon} />
      )}
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-line" />
    </span>
  );
}

/** A game's line under a name: the gamepad and the game, small and dimmed. */
export function GameLine({
  activity,
  className,
}: {
  readonly activity: Activity;
  readonly className?: string | undefined;
}) {
  const { t } = useTranslation('games');
  return (
    <span
      data-game=""
      data-still-icons
      className={cn('flex min-w-0 items-center gap-1 text-xs text-muted', className)}
    >
      <FilledGamepad className="size-3" />
      <span className="truncate">
        <SafeTrans
          t={t}
          i18nKey="activity.playingGame"
          values={{ name: activity.name }}
          components={{ hidden: <span className="sr-only" /> }}
        />
      </span>
    </span>
  );
}

/**
 * Under the name in a row (members, direct messages): their custom status if they've set one
 * (Klang 0.0.28: it's what they chose to say), and if not, the game they're playing.
 */
export function UserGameLine({
  userId,
  className,
}: {
  readonly userId: string;
  readonly className?: string | undefined;
}) {
  const status = useCustomStatus(userId);
  const activity = useActivity(userId);
  if (status) return <CustomStatusLine status={status} className={className} />;
  return activity ? <GameLine activity={activity} className={className} /> : null;
}

/**
 * What goes under the name in the friends list: the game if they're playing something and,
 * if not, their status. Like in Discord: knowing what they're up to is more than knowing
 * they're around.
 */
export function GameOrStatus({
  userId,
  status,
}: {
  readonly userId: string;
  readonly status: string;
}) {
  const custom = useCustomStatus(userId);
  const activity = useActivity(userId);
  if (custom) return <CustomStatusLine status={custom} className="pt-0.5 text-sm" />;
  if (activity) return <GameLine activity={activity} className="pt-0.5 text-sm" />;
  return <span className="block truncate pt-0.5 text-sm text-muted">{status}</span>;
}

/** In the profile: the game, with its tile and how long they've been playing. */
export function ProfileGame({ userId }: { readonly userId: string }) {
  const activity = useActivity(userId);
  const now = useNow();
  const { t } = useTranslation('games');
  const since = usePlayingSince();
  if (!activity) return null;

  return (
    <div className="flex flex-col gap-1.5" data-profile-game="">
      <p className="text-xs font-medium text-muted">{t('activity.playing')}</p>
      <div className="flex items-center gap-3">
        <GameTile cover={activity.cover} size="lg" />
        <div className="min-w-0 leading-tight">
          <p className="truncate text-base font-semibold text-primary">{activity.name}</p>
          <p className="pt-0.5 text-sm tabular-nums text-secondary">
            {since(activity.startedAt, now)}
          </p>
        </div>
      </div>
    </div>
  );
}

/**
 * The big cover, vertical like the game's box (`cover_big`, 264×374, uncropped): what's on
 * now in the profile. While it loads, its empty slot; without a cover or if it doesn't load,
 * the big gamepad in the same slot.
 */
function BigCover({ cover }: { readonly cover: string | null | undefined }) {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const shownCover = cover != null && cover !== failed ? cover : null;

  return (
    <span
      aria-hidden="true"
      data-still-icons
      data-big-cover={shownCover ? 'cover' : 'gamepad'}
      className="relative flex aspect-[3/4] w-24 shrink-0 items-center justify-center overflow-hidden rounded-ui bg-surface-hover text-secondary shadow-raised"
    >
      {shownCover ? (
        <img
          src={coverUrl(shownCover, 'cover_big')}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          onLoad={() => {
            setLoaded(shownCover);
          }}
          onError={() => {
            setFailed(shownCover);
          }}
          className={cn(
            'size-full object-cover opacity-0 transition-opacity duration-200 ease-out',
            loaded === shownCover && 'opacity-100',
          )}
        />
      ) : (
        <FilledGamepad className="size-8" />
      )}
      <span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-inset ring-line" />
    </span>
  );
}

/**
 * What's on now, in the profile: the main thing in the tab. The big cover, the game in large
 * type and how long they've been playing, over the same cover blurred (if there is one), so
 * it's clear at a glance that they're playing. No accent: playing isn't an action; the dot is
 * the "online" green, which is what it says: right now.
 */
function CurrentGame({ activity }: { readonly activity: Activity }) {
  const now = useNow();
  const { t } = useTranslation('games');
  const since = usePlayingSince();

  return (
    <section
      data-profile-game=""
      aria-label={t('activity.playingNow')}
      className="relative isolate overflow-hidden rounded-card bg-surface-raised shadow-raised"
    >
      {activity.cover ? (
        <img
          aria-hidden="true"
          src={coverUrl(activity.cover, 'cover_small')}
          alt=""
          draggable={false}
          decoding="async"
          referrerPolicy="no-referrer"
          className="pointer-events-none absolute inset-0 -z-10 size-full scale-125 object-cover opacity-30 blur-2xl"
        />
      ) : null}
      <div className="flex items-center gap-4 p-4">
        <BigCover cover={activity.cover} />
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="flex items-center gap-1.5 text-xs font-medium text-secondary">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-online" />
            {t('activity.playingNow')}
          </p>
          <p className="line-clamp-2 break-words text-xl font-semibold leading-tight text-primary text-balance">
            {activity.name}
          </p>
          <p className="text-sm tabular-nums text-secondary">{since(activity.startedAt, now)}</p>
        </div>
      </div>
    </section>
  );
}

/** A row of what's recent: tile, name and when. Quiet: what's on now is what leads. */
function RecentGameRow({ game, now }: { readonly game: RecentGame; readonly now: number }) {
  const f = useFormatter();
  return (
    <li className="flex h-12 items-center gap-3 px-1" data-recent-game="">
      <GameTile cover={game.cover} />
      <span className="min-w-0 flex-1 truncate text-sm text-primary">{game.name}</span>
      <time
        dateTime={game.lastPlayedAt}
        title={f.date(game.lastPlayedAt, { dateStyle: 'long', timeStyle: 'short' })}
        className="shrink-0 text-xs tabular-nums text-muted"
      >
        {f.timeAgo(game.lastPlayedAt, now)}
      </time>
    </li>
  );
}

/**
 * The profile's "Activity" tab (October 2026; docs/08): at the top
 * and large, the current game; below and quiet, what they've been playing lately, with when
 * and never how long (docs/02, `user_recent_games`). The recent ones are requested when the
 * profile opens and don't hold anything up: while they arrive, two skeleton rows. The current
 * game isn't repeated in the recent ones. `empty`, what's rendered if there's nothing at all.
 */
export function ProfileActivity({
  userId,
  empty,
}: {
  readonly userId: string;
  readonly empty: ReactNode;
}) {
  const { t } = useTranslation('games');
  const activity = useActivity(userId);
  const recent = useRecentGames(userId, activity);
  const now = useNow();
  const list = (recent.data ?? []).filter((game) => !activity || !isSameGame(game, activity));
  const loading = recent.isPending;
  const titleId = `recent-games-${userId}`;

  if (!activity && !loading && list.length === 0) return empty;

  return (
    <div className="flex flex-col gap-6 p-4">
      {activity ? <CurrentGame activity={activity} /> : null}
      {loading || list.length > 0 ? (
        <section aria-labelledby={titleId} className="flex flex-col gap-1">
          <h3 id={titleId} className="px-1 text-xs font-medium text-muted">
            {t('recent.title')}
          </h3>
          {loading ? (
            <div aria-hidden="true" className="flex flex-col">
              {[0, 1].map((i) => (
                <div key={i} className="flex h-12 items-center gap-3 px-1">
                  <Skeleton className="size-8 rounded-ui" />
                  <Skeleton className="h-3.5 w-36" />
                </div>
              ))}
            </div>
          ) : (
            <ul className="flex flex-col" data-recent-games="">
              {list.map((game) => (
                <RecentGameRow key={game.gameId ?? `own:${game.name}`} game={game} now={now} />
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}

/**
 * Under your name, on your card: your custom status if you've set one (Klang 0.0.28), and if
 * not, your game instead of your status.
 */
export function MyGameUnderName({
  userId,
  status,
}: {
  readonly userId: string;
  readonly status: string;
}) {
  const custom = useCustomStatus(userId);
  const game = useMyGame();
  if (custom) return <CustomStatusLine status={custom} />;
  if (!game) return <span className="block truncate text-xs text-muted">{status}</span>;
  return <GameLine activity={game} />;
}

/**
 * Sharing the game in the call you're in: opens the screen picker with the game's window
 * already chosen (or the browser's, which doesn't let us choose). Only if you're in one and
 * the channel lets you; outside a call, there's nobody to show it to.
 */
function ShareGameButton({ name }: { readonly name: string }) {
  const { t } = useTranslation('games');
  const connection = useVoice((state) => state.connection);
  const sharing = useVoice((state) => state.sharing);
  const guildId = useVoice((state) => state.guildId);
  const channelId = useVoice((state) => state.channelId);
  const canShare = useGatewayStore((state) => {
    if (state.privateChannels.some((c) => c.channelId === channelId)) return true;
    const permissions = state.servers
      .find((s) => s.id === guildId)
      ?.channels.find((c) => c.id === channelId)?.permissions;
    return permissions !== undefined && can(permissions, Permission.SCREEN_SHARE);
  });
  if (connection !== 'connected' || sharing || !canShare) return null;

  return (
    <IconButton
      animation="rise"
      label={t('activity.shareInCall', { name })}
      size="sm"
      onClick={() => {
        // On desktop, the picker opens with the game's window already chosen.
        requestGameWindow(useLocalGame.getState().game);
        void startScreenShare();
      }}
    >
      <MonitorUp aria-hidden="true" />
    </IconButton>
  );
}

/**
 * Above your card, like in Discord: the game you have open and how long you've been playing.
 * It comes in like the voice bar, from a thin line downwards.
 */
export function GameBar() {
  const game = useMyGame();
  const now = useNow();
  const { t } = useTranslation('games');
  const since = usePlayingSince();
  if (!game) return null;

  return (
    <div
      data-game-bar=""
      className="flex animate-[fade-in_200ms_var(--ease-out)] items-center gap-2.5 border-b border-line px-2.5 py-2"
    >
      <GameTile cover={game.cover} />
      <div className="min-w-0 flex-1 leading-tight" aria-live="polite">
        <p className="truncate text-sm font-semibold text-primary">
          <SafeTrans
            t={t}
            i18nKey="activity.playingGame"
            values={{ name: game.name }}
            components={{ hidden: <span className="sr-only" /> }}
          />
        </p>
        <p className="truncate text-xs tabular-nums text-muted">{since(game.startedAt, now)}</p>
      </div>
      <ShareGameButton name={game.name} />
    </div>
  );
}

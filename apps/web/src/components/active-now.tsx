/**
 * "Active now", the right column of Friends (docs/00, docs/08), like Discord's: what your
 * friends are playing and which call they're in, with whom and whether someone is sharing
 * their screen, with a button to join or to watch it.
 *
 * Everything comes from what the gateway already brings (`lib/active-now.ts`): the calls,
 * from the voice states of the channels you see (what you don't see doesn't arrive, not even
 * that there's a call), and the games, from what the gateway hands out with each person's
 * privacy.
 *
 * Performance: the column subscribes to the list of keys (strings, with `useShallow`), and
 * each card to its own: a new message doesn't repaint it, and a friend changing game repaints
 * their card and nothing else. The list is virtualized: with many friends it can grow.
 */
import { useActivity, useStatusOf, useGatewayStore, useProfile } from '@klang/client/gateway-store';
import { voiceJoinDenial, type PublicUser, type VoiceState } from '@klang/shared';
import { Avatar, Button, LiveBadge, onRightClick, cn } from '@klang/ui';
import { UserRoundPlus } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { MonitorUp, Volume2 } from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import {
  friendsInCall,
  activeNowKeys,
  activeNowEntry,
  visibleFriendIds,
  screenToWatch,
} from '../lib/active-now.js';
import { startCall } from '../lib/calls.js';
import { useNow, usePlayingSince } from '../lib/games.js';
import type { OpenProfile } from '../lib/profile-card.js';
import { joinVoice, useVoice, watchScreen } from '../lib/voice.js';

import { GameTile, UserGameLine, FilledGamepad } from './activity.js';
import { LiveAvatar } from './live-profile.js';

/** What the column does with a person: open their profile or their menu (the Friends ones). */
interface UserActions {
  readonly onViewProfile: OpenProfile;
  readonly onMenu: (user: PublicUser, x: number, y: number) => void;
}

/** Room between cards: the virtualizer sets it, since it's what places them. */
const GAP = 8;
/** What they're expected to measure before measuring them: only for the first placement. */
const CALL_HEIGHT = 172;
const GAME_HEIGHT = 88;
/** Friends with their own row inside a call; the rest of the room, in the stack of faces. */
const FRIENDS_WITH_ROW = 3;
const FACES_IN_STACK = 6;

export function ActiveNow({
  onViewProfile,
  onMenu,
  onAddFriend,
}: UserActions & { readonly onAddFriend: () => void }) {
  const { t } = useTranslation('people');
  // Strings and element-by-element comparison: what doesn't change the list doesn't repaint it.
  const keys = useGatewayStore(useShallow(activeNowKeys));
  const hasFriends = useGatewayStore((state) =>
    state.relationships.some((relationship) => relationship.type === 'friend'),
  );
  const scrollRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: keys.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (keys[index]?.startsWith('voice:') ? CALL_HEIGHT : GAME_HEIGHT),
    gap: GAP,
    overscan: 4,
    getItemKey: (index) => keys[index] ?? index,
  });

  return (
    <aside
      aria-labelledby="active-now-title"
      className="hidden w-active-now shrink-0 flex-col border-l border-line bg-surface-base xl:flex"
    >
      {/* At the height of the Friends header, with the same line below. */}
      <header className="flex h-14 shrink-0 items-center border-b border-line px-4">
        <h2 id="active-now-title" className="truncate text-lg font-semibold tracking-tight">
          {t('activeNow.title')}
        </h2>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {keys.length === 0 ? (
          <EmptyState hasFriends={hasFriends} onAddFriend={onAddFriend} />
        ) : (
          <ul
            aria-label={t('activeNow.list')}
            style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
          >
            {virtualizer.getVirtualItems().map((item) => {
              const entry = activeNowEntry(String(item.key));
              if (!entry) return null;
              return (
                <li
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 top-0 w-full"
                  style={{ transform: `translateY(${String(item.start)}px)` }}
                >
                  {entry.kind === 'voice' ? (
                    <CallCard
                      guildId={entry.guildId}
                      channelId={entry.channelId}
                      onViewProfile={onViewProfile}
                      onMenu={onMenu}
                    />
                  ) : (
                    <GameCard userId={entry.userId} onViewProfile={onViewProfile} onMenu={onMenu} />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}

/**
 * With nothing to show. It invites what fills it: with friends, waiting for them to do
 * something (there's no button to speed it up); without them, adding someone.
 */
function EmptyState({
  hasFriends,
  onAddFriend,
}: {
  readonly hasFriends: boolean;
  readonly onAddFriend: () => void;
}) {
  const { t } = useTranslation('people');
  return (
    <div className="flex animate-[rise-in_360ms_var(--ease-out)_both] flex-col items-center gap-2 px-4 pt-10 text-center">
      <span
        data-still-icons
        className="mb-1 flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary shadow-raised"
      >
        <FilledGamepad className="size-[22px]" />
      </span>
      <h3 className="text-base font-semibold text-balance">{t('activeNow.empty.title')}</h3>
      <p className="text-sm text-pretty text-secondary">
        {hasFriends ? t('activeNow.empty.text') : t('activeNow.empty.noFriends')}
      </p>
      {hasFriends ? null : (
        <Button variant="secondary" size="sm" className="mt-2" onClick={onAddFriend}>
          <UserRoundPlus aria-hidden="true" />
          {t('friends.tabs.addFriend')}
        </Button>
      )}
    </div>
  );
}

/** A person with their current status, subscribed only to theirs. */
function FaceWithStatus({ user, size }: { readonly user: PublicUser; readonly size: 'sm' | 'md' }) {
  const status = useStatusOf(user);
  return <LiveAvatar user={user} size={size} status={status} />;
}

/** A friend playing: their face, their name, the game with its cover and since when. */
function GameCard({ userId, onViewProfile, onMenu }: UserActions & { readonly userId: string }) {
  const { t } = useTranslation('people');
  const activity = useActivity(userId);
  const snapshot = useGatewayStore(
    (state) => state.relationships.find((relationship) => relationship.user.id === userId)?.user,
  );
  const now = useNow();
  const since = usePlayingSince();
  if (!activity || !snapshot) return null;

  return (
    <PersonButton
      snapshot={snapshot}
      onViewProfile={onViewProfile}
      onMenu={onMenu}
      label={(name) => t('activeNow.game.label', { name, game: activity.name })}
    >
      {(user) => (
        <>
          <FaceWithStatus user={user} size="md" />
          <span className="min-w-0 flex-1 leading-tight">
            <span className="block truncate text-base font-semibold">{user.displayName}</span>
            <span className="block truncate pt-0.5 text-sm text-secondary">{activity.name}</span>
            <span data-tabular className="block truncate pt-0.5 text-xs text-muted">
              {since(activity.startedAt, now)}
            </span>
          </span>
          <GameTile cover={activity.cover} size="lg" />
        </>
      )}
    </PersonButton>
  );
}

/**
 * What's clicked on a person in the column: click, their profile; right click, their menu (the
 * Friends one). With their current profile on top of the friendship's copy.
 */
function PersonButton({
  snapshot,
  label,
  onViewProfile,
  onMenu,
  children,
}: UserActions & {
  readonly snapshot: PublicUser;
  readonly label: (name: string) => string;
  readonly children: (user: PublicUser) => ReactNode;
}) {
  const user = useProfile(snapshot);
  return (
    <div
      className="group/user rounded-card"
      {...onRightClick((x, y) => {
        onMenu(user, x, y);
      })}
    >
      <button
        type="button"
        data-active-now="game"
        data-animates-images
        aria-label={label(user.displayName)}
        onClick={(event) => {
          onViewProfile(user, event.currentTarget);
        }}
        className="flex w-full items-center gap-3 rounded-card bg-surface-raised p-3 text-left shadow-raised outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover group-data-menu-open/user:bg-surface-hover"
      >
        {children(user)}
      </button>
    </div>
  );
}

/** Where the call is, with just enough to paint it: primitives, for `useShallow`. */
interface CallPlace {
  readonly kind: 'server' | 'dm' | 'group' | 'none';
  readonly title: string;
  readonly subtitle: string;
  readonly icon: string | null;
  readonly permissions: string;
  readonly limit: number | null;
  readonly tier: number;
  readonly conversation: string | null;
}

const NO_VOICE_STATES: readonly VoiceState[] = [];

/**
 * A call with friends in it: where (the channel and its server, or the group or the DM), who
 * (the friends with their row and their game; the rest, in the stack of faces), whether
 * someone is sharing their screen, since when, and joining or watching the screen.
 */
function CallCard({
  guildId,
  channelId,
  onViewProfile,
  onMenu,
}: UserActions & { readonly guildId: string; readonly channelId: string }) {
  const { t } = useTranslation('people');
  const navigate = useNavigate();
  const me = useGatewayStore((state) => state.user?.id ?? null);
  // This room's and nothing else: the objects of whoever doesn't change are kept in the store.
  const participants = useGatewayStore(
    useShallow((state) => {
      const ofGuild = state.voiceStates[guildId];
      if (!ofGuild) return NO_VOICE_STATES;
      return Object.values(ofGuild).filter((voiceState) => voiceState.channelId === channelId);
    }),
  );
  // The friends in view, as ids: it changes if one connects or leaves, not with any presence.
  const friendIds = useGatewayStore(useShallow(visibleFriendIds));
  const place = useGatewayStore(
    useShallow((state): CallPlace => {
      const server = state.servers.find((s) => s.id === guildId);
      if (server) {
        const channel = server.channels.find((c) => c.id === channelId);
        return {
          kind: 'server',
          title: channel?.name ?? '',
          subtitle: server.name,
          icon: server.iconUrl,
          permissions: channel?.permissions ?? '0',
          limit: channel?.userLimit ?? null,
          tier: server.tier,
          conversation: null,
        };
      }
      const privateChannel = state.privateChannels.find((p) => p.guildId === guildId);
      if (privateChannel) {
        return {
          kind: privateChannel.type,
          title:
            privateChannel.name ??
            privateChannel.recipients.map((recipient) => recipient.displayName).join(', '),
          subtitle: '',
          icon: privateChannel.iconUrl,
          permissions: '0',
          limit: null,
          tier: 0,
          conversation: privateChannel.channelId,
        };
      }
      return {
        kind: 'none',
        title: '',
        subtitle: '',
        icon: null,
        permissions: '0',
        limit: null,
        tier: 0,
        conversation: null,
      };
    }),
  );
  const myChannel = useVoice((state) => (state.connection === 'out' ? null : state.channelId));
  const now = useNow();
  const since = usePlayingSince();

  const friends = new Set(friendIds);
  const withRow = friendsInCall(participants, friends);
  const screen = screenToWatch(participants, friends, me);
  if (place.kind === 'none' || withRow.length === 0) return null;

  const inside = myChannel === channelId;
  const isPrivate = place.kind !== 'server';
  const blockReason = isPrivate
    ? null
    : voiceJoinDenial({
        type: 'voice',
        permissions: BigInt(place.permissions),
        userLimit: place.limit,
        occupants: participants.length,
        alreadyInside: inside,
      });
  const startedAt = participants
    .map((voiceState) => voiceState.channelSince)
    .filter(Boolean)
    .sort()[0];

  // In a DM, the friend is the other person: the call is with you.
  const title = place.kind === 'dm' ? t('activeNow.call.withYou') : place.title;
  const subtitle =
    place.kind === 'group' ? t('activeNow.call.group') : place.kind === 'dm' ? '' : place.subtitle;
  const rest = participants.filter(
    (voiceState) =>
      !withRow.slice(0, FRIENDS_WITH_ROW).some((friend) => friend.userId === voiceState.userId),
  );

  /** Joining: in a server you stay where you are; in a DM or group, to its conversation. */
  const join = async (): Promise<void> => {
    if (isPrivate) {
      if (!inside) await startCall(guildId, channelId, false);
      if (place.conversation) {
        void navigate({ to: '/messages/$channelId', params: { channelId: place.conversation } });
      }
      return;
    }
    if (!inside) await joinVoice(guildId, channelId, place.tier);
  };

  return (
    <article
      data-active-now="call"
      aria-label={
        place.kind === 'dm'
          ? t('activeNow.call.dmLabel', { name: withRow[0]?.user.displayName ?? '' })
          : t('activeNow.call.label', { place: title })
      }
      className="flex flex-col gap-3 rounded-card bg-surface-raised p-3 shadow-raised"
    >
      <div className="flex items-center gap-3">
        {place.kind === 'dm' ? (
          <span className="flex size-8 shrink-0 items-center justify-center rounded-ui bg-surface-hover text-online">
            <Volume2 aria-hidden="true" className="size-4" />
          </span>
        ) : (
          <Avatar
            name={place.kind === 'server' ? place.subtitle : place.title}
            src={place.icon}
            shape="square"
            size="md"
          />
        )}
        <div className="min-w-0 flex-1 leading-tight">
          <p className="flex min-w-0 items-center gap-1.5 text-base font-semibold">
            {place.kind === 'server' ? (
              <Volume2 aria-hidden="true" className="size-4 shrink-0 text-online" />
            ) : null}
            <span className="truncate">{title}</span>
          </p>
          {subtitle ? <p className="truncate pt-0.5 text-xs text-muted">{subtitle}</p> : null}
        </div>
      </div>

      <ul
        className="flex flex-col gap-0.5"
        aria-label={t('activeNow.call.whoIsIn', { count: participants.length })}
      >
        {withRow.slice(0, FRIENDS_WITH_ROW).map((voiceState) => (
          <FriendInCall
            key={voiceState.userId}
            voiceState={voiceState}
            onViewProfile={onViewProfile}
            onMenu={onMenu}
            onWatchScreen={
              voiceState.selfStream && voiceState.userId !== me && blockReason === null
                ? () => {
                    void join().then(() => {
                      watchScreen(voiceState.userId);
                    });
                  }
                : null
            }
          />
        ))}
      </ul>

      {rest.length > 0 ? (
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="flex -space-x-1.5">
            {rest.slice(0, FACES_IN_STACK).map((voiceState) => (
              <span key={voiceState.userId} className="rounded-full ring-2 ring-surface-raised">
                <LiveAvatar user={voiceState.user} size="xs" />
              </span>
            ))}
          </span>
          <span data-tabular className="truncate text-xs text-muted">
            {t('activeNow.call.more', { count: rest.length })}
          </span>
        </div>
      ) : null}

      <div className="flex min-h-8 items-center gap-2">
        <p data-tabular className="min-w-0 flex-1 truncate text-xs text-muted">
          {startedAt ? since(startedAt, now) : null}
        </p>
        {screen && blockReason === null ? (
          <Button
            variant="secondary"
            size="sm"
            aria-label={t('activeNow.call.watchScreenOf', {
              name: screen.user.displayName,
            })}
            onClick={() => {
              void join().then(() => {
                watchScreen(screen.userId);
              });
            }}
          >
            <MonitorUp aria-hidden="true" />
            {t('activeNow.call.watchScreen')}
          </Button>
        ) : null}
        {inside ? (
          <span className="shrink-0 text-sm text-secondary">{t('activeNow.call.youAreIn')}</span>
        ) : blockReason === 'full' ? (
          <span className="shrink-0 text-sm text-muted">{t('activeNow.call.full')}</span>
        ) : blockReason !== null ? (
          <span className="shrink-0 text-sm text-muted">{t('activeNow.call.noPermission')}</span>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void join();
            }}
          >
            {t('activeNow.call.join')}
          </Button>
        )}
      </div>
    </article>
  );
}

/** A friend in a call: their face with their status, their name, their game and whether they're sharing. */
function FriendInCall({
  voiceState,
  onViewProfile,
  onMenu,
  onWatchScreen,
}: UserActions & {
  readonly voiceState: VoiceState;
  readonly onWatchScreen: (() => void) | null;
}) {
  const { t } = useTranslation('people');
  const user = useProfile(voiceState.user);
  const activity = useActivity(voiceState.userId);

  return (
    <li
      data-animates-images
      className="group/user -mx-1.5 flex items-center gap-1 rounded-ui pr-1 transition-colors duration-150 ease-out hover:bg-surface-hover data-menu-open:bg-surface-hover"
      {...onRightClick((x, y) => {
        onMenu(user, x, y);
      })}
    >
      <button
        type="button"
        onClick={(event) => {
          onViewProfile(user, event.currentTarget);
        }}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2.5 rounded-ui px-1.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover',
          activity ? 'h-11' : 'h-9',
        )}
      >
        <FaceWithStatus user={user} size="sm" />
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-sm font-medium">{user.displayName}</span>
          <UserGameLine userId={voiceState.userId} />
        </span>
      </button>
      {voiceState.selfStream && onWatchScreen ? (
        <LiveBadge
          label={t('activeNow.call.watchScreenOf', { name: user.displayName })}
          onClick={onWatchScreen}
        >
          {t('activeNow.call.live')}
        </LiveBadge>
      ) : voiceState.selfStream ? (
        <LiveBadge>{t('activeNow.call.live')}</LiveBadge>
      ) : null}
    </li>
  );
}

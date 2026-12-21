/**
 * Someone's profile, and the pieces it shares with yours (Settings › Profile) and with
 * a DM's right column: the card with its strip or banner, the subscriber badge and the
 * dates.
 */
import { useMembers, useProfile, usePresence } from '@klang/client/gateway-store';
import {
  UserFlag,
  hasUserFlag,
  type PresenceStatus,
  type ProfileLink,
  type PublicUser,
  type Server,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  IconButton,
  Menu,
  MenuContent,
  MenuTrigger,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  cn,
  personColor,
} from '@klang/ui';
import { MessageCircle, X } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { CalendarDays, Gamepad2, Gem, Link2, MoreHorizontal, UserCheck } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { shownPresence } from '../lib/bots.js';
import { useOpenDirectMessage } from '../lib/conversations.js';
import { dmClosedReason, useFriendsSince, useFriendshipState } from '../lib/friendship.js';
import { gateway } from '../lib/gateway.js';
import { useServerProfile } from '../lib/guild-profile.js';
import { useSellsPlans } from '../lib/instance.js';
import { useMutuals } from '../lib/mutuals.js';
import { useNickname } from '../lib/nicknames.js';
import { profileThemeOf, type ProfileTheme } from '../lib/profile-theme.js';
import { hex } from '../lib/servers.js';
import { useCurrentUser } from '../lib/session.js';

import { ProfileActivity } from './activity.js';
import { BannerImage } from './banner.js';
import { BotAbout } from './bot-about.js';
import { BotTagFor } from './bot-tag.js';
import { ProfileCustomStatus } from './custom-status.js';
import { FriendshipButton, useClosedDmText } from './friendship.js';
import { OvertureBadge } from './overture.js';
import { useUserMenu } from './user-menu.js';
import { UserNote } from './user-note.js';

/**
 * The Plus and Pro badge (docs/06): a bit of `flags`, everyone sees it. Only where plans are
 * sold: in a self-hosted install nobody pays (docs/14).
 */
export function SubscriberBadge({ flags }: { readonly flags: string }) {
  const { t } = useTranslation('people');
  const billing = useSellsPlans();
  if (!billing || !hasUserFlag(flags, UserFlag.SUBSCRIBER)) return null;
  return (
    <Tooltip label={t('profile.subscriber')} side="top">
      <span className="inline-flex shrink-0 text-accent-text">
        <Gem aria-label={t('profile.subscriber')} className="size-4" />
      </span>
    </Tooltip>
  );
}

/** The accent colour is stored as a 24-bit integer; the input gives it as `#rrggbb`. */
export function toHex(color: number | null): string {
  return `#${(color ?? 0x6d4aff).toString(16).padStart(6, '0')}`;
}

/**
 * The strip at the top of the profile, the same colour as its avatar.
 *
 * It is the only place in the app where each person's colour rules in a big way, and
 * that is why everything else around it is neutral. With no colour chosen, the one from
 * their name shows: a default violet would make every profile look the same.
 */
function stripBackground(name: string, color: string | null): string {
  const base = personColor(name, color === null ? null : Number.parseInt(color.slice(1), 16));
  return `linear-gradient(135deg, color-mix(in oklch, ${base} 85%, white), color-mix(in oklch, ${base} 75%, black))`;
}

/**
 * The avatar on the profile, in px: 80 px with a 6 px ring, climbing 44 px onto the strip or
 * banner, after the body's side padding (`px-5`).
 *
 * The ring is cut, not painted (docs/08, as on Discord): a round hole in the strip or banner,
 * so what shows through is whatever is really behind it, the same as beside the avatar (the
 * card, the panel, a profile's gradient), with or without a theme, in light and in dark. A
 * painted ring was one flat colour over a gradient, and its lower half read as another disc.
 */
const AVATAR = 80;
const RING = 6;
const OUTER = AVATAR / 2 + RING;
const OVERLAP = 44;
const SIDE = 20;
/** The hole's centre, from the strip's left and its bottom edge (the ring overhangs it). */
const HOLE_AT = `${String(SIDE + OUTER)}px calc(100% + ${String(OUTER - OVERLAP)}px)`;
/** Half a pixel of soft edge on each side, like the browser's antialiasing of a circle. */
const HOLE_IN = `${String(OUTER - 0.5)}px`;
const HOLE_OUT = `${String(OUTER + 0.5)}px`;
/** The strip or banner, with the hole. */
const STRIP_MASK = `radial-gradient(circle at ${HOLE_AT}, transparent ${HOLE_IN}, #000 ${HOLE_OUT})`;
/** Only the hole, for what a theme adds inside it (`ProfileTheme.ringVeil`). */
const HOLE_MASK = `radial-gradient(circle at ${HOLE_AT}, #000 ${HOLE_IN}, transparent ${HOLE_OUT})`;

/**
 * A profile card: strip (or banner), the avatar mounted on top and the name.
 *
 * The banner is 5:2, as in Discord, and its box has that size before the image arrives:
 * underneath, the strip in its colour shows, so while loading there is no gap or jump,
 * only the colour that the photo then covers.
 */
export function ProfileHeader({
  name,
  username,
  avatarUrl,
  bannerUrl,
  color,
  status,
  alt,
  isOwn = false,
  avatarAction,
  pronouns = null,
  below,
  theme = null,
  children,
}: {
  readonly name: string;
  readonly username: string;
  /** Their pronouns (Klang 0.0.28, P2), under the username. */
  readonly pronouns?: string | null | undefined;
  /** What goes under the username and the pronouns: their custom status (P1). */
  readonly below?: ReactNode;
  /**
   * Their two-colour theme (P4): the strip lets the gradient through, and the hole of the ring
   * gets the veil (lib/profile-theme.ts). Whoever wears it paints the gradient.
   */
  readonly theme?: ProfileTheme | null;
  /** If it is yours: your username is covered in streamer mode (docs/00). */
  readonly isOwn?: boolean;
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly color: string | null;
  readonly status?: PresenceStatus | undefined;
  readonly alt?: string | undefined;
  /** If the avatar leads somewhere (on the card, to the full profile), with its label. */
  readonly avatarAction?: { readonly label: string; readonly onClick: () => void };
  readonly children?: ReactNode;
}) {
  const { t } = useTranslation('common');
  const hiddenText = t('streamer.hidden');
  const avatar = (
    <Avatar
      name={name}
      src={avatarUrl}
      accentColor={color === null ? null : Number.parseInt(color.slice(1), 16)}
      size="xl"
      status={status}
      showStatusName
      alt={alt}
      // Inside the profile everything moves (docs/08, animated media).
      animate="always"
    />
  );
  return (
    <div>
      <div className="relative">
        <div
          data-banner={bannerUrl === null ? undefined : ''}
          className={cn('relative overflow-hidden', bannerUrl === null ? 'h-24' : 'aspect-[5/2]')}
          // The mask is on the box, not on a copy of the image: an animated banner keeps moving.
          style={{
            maskImage: STRIP_MASK,
            ...(theme ? undefined : { backgroundImage: stripBackground(name, color) }),
          }}
        >
          {bannerUrl === null ? null : <BannerImage src={bannerUrl} />}
        </div>
        {/* With a theme, the strip's height of the gradient has no veil (it is the strip): in
            the hole, the veil goes on, so the ring is the body's colour all the way round. */}
        {theme ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{ ...theme.ringVeil, maskImage: HOLE_MASK }}
          />
        ) : null}
      </div>
      <div className="px-5 pb-4">
        {/* The avatar over the hole: `relative` so it paints over the strip. A fixed square box
            with the avatar centred: an inline box around it took the line's descender too, and
            the ring came out 5 px thicker at the bottom. */}
        <div
          data-avatar-ring=""
          className="relative mb-2 flex items-center justify-center"
          style={{ width: OUTER * 2, height: OUTER * 2, marginTop: -OVERLAP }}
        >
          {avatarAction ? (
            <button
              type="button"
              aria-label={avatarAction.label}
              onClick={avatarAction.onClick}
              className="flex rounded-full outline-none transition-[filter] duration-150 ease-out hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
            >
              {avatar}
            </button>
          ) : (
            avatar
          )}
        </div>
        {children}
        {/* The pronouns go on the username's line (docs/08, more profile): quieter, with room
            between the two instead of a middle dot. */}
        <p className="flex min-w-0 items-baseline gap-2.5">
          <span
            data-private={isOwn ? 'details' : undefined}
            data-hidden-label={isOwn ? hiddenText : undefined}
            className="min-w-0 truncate text-base text-secondary"
          >
            {username}
          </span>
          {pronouns ? (
            <span
              data-pronouns=""
              className="min-w-0 max-w-[55%] shrink-0 truncate text-sm text-muted"
            >
              {pronouns}
            </span>
          ) : null}
        </p>
        {below}
      </div>
    </div>
  );
}

/**
 * Wears someone's two-colour theme (P4) if they have one: the gradient and the colours of what
 * goes inside (lib/profile-theme.ts). Without one, just the element.
 */
export function ProfileThemed({
  theme,
  className,
  children,
  as: Element = 'div',
  label,
  scrollsInside = false,
}: {
  readonly theme: ProfileTheme | null;
  readonly className?: string | undefined;
  readonly children: ReactNode;
  readonly as?: 'div' | 'section' | 'aside';
  readonly label?: string | undefined;
  /**
   * Whether what scrolls is a part inside (it paints `theme.backgroundStyle` itself): then this
   * only takes the colours, over the bottom colour, for what follows it (a footer).
   */
  readonly scrollsInside?: boolean;
}) {
  return (
    <Element
      data-profile-theme={theme?.tone}
      // An open profile: with "reduce motion", its avatar and banner move with the pointer
      // anywhere on it (theme.css, docs/08).
      data-profile-media=""
      aria-label={label}
      className={className}
      style={
        theme && scrollsInside
          ? { ...theme.colorsStyle, backgroundColor: theme.base }
          : theme?.style
      }
    >
      {children}
    </Element>
  );
}

/** The theme of a user's two colours, or null. */
export function useProfileTheme(user: Pick<PublicUser, 'profileColors'> | null | undefined) {
  const top = user?.profileColors?.[0];
  const bottom = user?.profileColors?.[1];
  // By value: a copy that arrives again with the same colours doesn't recompute it.
  return useMemo(
    () => (top === undefined || bottom === undefined ? null : profileThemeOf([top, bottom])),
    [top, bottom],
  );
}

/**
 * Their bio. In the card (and its preview in Settings) it stops at three lines and, if it's
 * longer, "View full profile" right under it says where the rest is (docs/08, the profile
 * card); elsewhere, whole.
 */
export function ProfileBio({
  bio,
  clamp = false,
  onViewFull,
}: {
  readonly bio: string;
  /** Three lines at most. */
  readonly clamp?: boolean;
  /** Clamped, with the way to the full profile when it doesn't fit. */
  readonly onViewFull?: (() => void) | undefined;
}) {
  const { t } = useTranslation('people');
  const [clipped, setClipped] = useState(false);
  const clamped = clamp || onViewFull !== undefined;
  return (
    <div className="flex flex-col items-start gap-0.5">
      <p
        // Measured once it's painted: whether three lines are enough for it.
        ref={
          onViewFull
            ? (element) => {
                if (element) setClipped(element.scrollHeight > element.clientHeight + 1);
              }
            : undefined
        }
        className={cn(
          'max-w-full whitespace-pre-line break-words text-base text-primary',
          clamped && 'line-clamp-3',
        )}
      >
        {bio}
      </p>
      {onViewFull && clipped ? (
        <button
          type="button"
          onClick={onViewFull}
          className="rounded-sm text-sm font-medium text-secondary outline-none hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          {t('dmProfilePanel.viewFullProfile')}
        </button>
      ) : null}
    </div>
  );
}

/** Where a link goes, shown next to its label: a label can say anything. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** The chips of the profile (links, roles): the same pill, so they read as one family. */
const CHIP = 'flex h-6 max-w-full items-center gap-1.5 rounded-full bg-surface-hover';

/**
 * Their links (P5), up to three, in one row of chips that wraps: the label (or where it goes,
 * without one) and, with a label, the site it goes to, quieter, so a label can't hide it. In a
 * new tab, like a message's links.
 */
export function ProfileLinks({ links }: { readonly links: readonly ProfileLink[] | undefined }) {
  const { t } = useTranslation('people');
  if (!links || links.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label={t('profile.links')} data-profile-links="">
      {links.map((link) => (
        <li key={link.url} className="min-w-0 max-w-full">
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer nofollow ugc"
            title={link.url}
            className={cn(
              CHIP,
              'group/link px-2.5 text-xs outline-none focus-visible:outline-2 focus-visible:outline-accent-hover',
            )}
          >
            <span data-still-icons className="contents">
              <Link2 aria-hidden="true" className="size-3 shrink-0 text-muted" />
            </span>
            <span className="min-w-0 truncate font-medium text-primary underline decoration-transparent underline-offset-2 transition-[text-decoration-color] group-hover/link:decoration-current">
              {link.label ?? hostOf(link.url)}
            </span>
            {link.label === null ? null : (
              <span className="min-w-0 shrink truncate text-muted">{hostOf(link.url)}</span>
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * Someone's roles in a server, from the highest to the lowest, as chips with their colour.
 * Without a title: the coloured dots say what they are, and the list is named for the screen
 * reader. Without roles, nothing.
 *
 * They come from the member list already in memory. If that person hasn't been loaded
 * yet (a big server, someone who wrote long ago), they are requested by name from the
 * gateway and show up as soon as they arrive, without blocking the rest of the profile.
 */
export function ServerRoles({
  server,
  user,
  max,
}: {
  readonly server: Server;
  readonly user: PublicUser;
  /** How many to show at most (the card); the rest, as "+N". Without it, all of them. */
  readonly max?: number;
}) {
  const { t } = useTranslation('people');
  const member = useMembers(server.id)[user.id];
  const [searched, setSearched] = useState(false);

  useEffect(() => {
    if (member) return;
    let alive = true;
    void gateway.searchMembers(server.id, user.username).then(() => {
      if (alive) setSearched(true);
    });
    return () => {
      alive = false;
    };
  }, [member, server.id, user.username]);

  const all = member
    ? server.roles
        .filter((role) => !role.isEveryone && member.roleIds.includes(role.id))
        .sort((a, b) => b.position - a.position)
    : [];
  const roles = max === undefined ? all : all.slice(0, max);
  const extra = all.length - roles.length;

  if (!member && !searched) {
    return (
      <div className="flex gap-1.5" aria-hidden="true">
        <span className="h-6 w-20 animate-pulse rounded-full bg-surface-hover" />
        <span className="h-6 w-14 animate-pulse rounded-full bg-surface-hover" />
      </div>
    );
  }
  if (all.length === 0) return null;
  return (
    <ul
      className="flex flex-wrap gap-1.5"
      aria-label={t('profile.rolesIn', { server: server.name })}
    >
      {roles.map((role) => (
        <li key={role.id} className={cn(CHIP, 'pl-2 pr-2.5 text-xs font-medium text-primary')}>
          <span
            aria-hidden="true"
            className="size-2.5 shrink-0 rounded-full"
            style={{
              backgroundColor: role.color === 0 ? 'var(--text-muted)' : hex(role.color),
            }}
          />
          <span className="min-w-0 truncate">{role.name}</span>
        </li>
      ))}
      {extra > 0 ? (
        <li className={cn(CHIP, 'px-2 text-xs font-medium text-secondary')}>+{extra}</li>
      ) : null}
    </ul>
  );
}

/**
 * "Member since" and, if you are friends, "Friends since" (October
 * 2026, as in Discord): a short line each with its icon, the date with the short month. The
 * friendship comes from the relationship already in memory: nothing is requested.
 */
export function ProfileDates({ user }: { readonly user: PublicUser }) {
  const { t } = useTranslation('people');
  const f = useFormatter();
  const friendsSince = useFriendsSince(user.id);
  const formatDate = (iso: string) =>
    f.date(iso, { day: 'numeric', month: 'short', year: 'numeric' });

  return (
    <ul data-still-icons className="flex flex-col gap-1 text-sm text-secondary">
      <li className="flex min-w-0 items-center gap-2">
        <CalendarDays aria-hidden="true" className="size-4 shrink-0 text-muted" />
        <span className="min-w-0">
          {t('profile.memberSinceDate', { date: formatDate(user.createdAt) })}
        </span>
      </li>
      {friendsSince === null ? null : (
        <li className="flex min-w-0 items-center gap-2" data-friends-since="">
          <UserCheck aria-hidden="true" className="size-4 shrink-0 text-muted" />
          <span className="min-w-0">
            {t('profile.friendsSinceDate', { date: formatDate(friendsSince) })}
          </span>
        </li>
      )}
    </ul>
  );
}

/** What an empty tab says: centred and quiet, like the empty states (docs/08). */
function Empty({ icon, children }: { readonly icon?: ReactNode; readonly children: ReactNode }) {
  return (
    <div
      data-still-icons
      className="flex min-h-40 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center"
    >
      {icon ? (
        <span className="flex size-12 items-center justify-center rounded-card bg-surface-raised text-muted shadow-raised [&_svg]:size-5">
          {icon}
        </span>
      ) : null}
      <p className="text-base text-muted text-pretty">{children}</p>
    </div>
  );
}

const LIST_ROW =
  'flex h-11 w-full items-center gap-3 rounded-ui px-3 text-left text-base outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover';

type Tab = 'activity' | 'friends' | 'servers';

/**
 * The profile's right column: "Activity" and, if it is someone else, "N mutual friends"
 * and "N mutual servers", as in Discord. What you have in common is fetched on
 * opening and doesn't hold the card back: the tabs show right away, and add their number
 * when it arrives.
 */
function ProfileTabs({
  user,
  isMine,
  onViewProfile,
  onGoToServer,
}: {
  readonly user: PublicUser;
  readonly isMine: boolean;
  readonly onViewProfile: (user: PublicUser) => void;
  readonly onGoToServer: (guildId: string) => void;
}) {
  const { t } = useTranslation('people');
  const [tab, setTab] = useState<Tab>('activity');
  const presenceOf = usePresence();
  const mutual = useMutuals(user.id, { enabled: !isMine });
  const friends = mutual.data?.mutualFriends;
  const servers = mutual.data?.mutualGuilds;

  const list = (content: ReactNode) =>
    mutual.isError ? (
      <Empty>{t('dmProfilePanel.mutualError')}</Empty>
    ) : mutual.isPending ? (
      <div className="flex flex-col gap-0.5 p-2" aria-hidden="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex h-11 items-center gap-3 px-3">
            <Skeleton className="size-8 rounded-full" />
            <Skeleton className="h-3.5 w-32" />
          </div>
        ))}
      </div>
    ) : (
      content
    );

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        setTab(value as Tab);
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* On the right it leaves room for closing, which sits on top in the corner. */}
      <TabsList className="h-14 shrink-0 overflow-x-auto border-b border-line px-3 max-md:border-t md:px-4 md:pr-14">
        <TabsTrigger value="activity">{t('profile.tabs.activity')}</TabsTrigger>
        {isMine ? null : (
          <>
            {/* A bot has no friends (docs/12, 11.4): only the servers you share. */}
            {user.bot === true ? null : (
              <TabsTrigger value="friends" data-tab="friends">
                {friends === undefined
                  ? t('dmProfilePanel.mutualFriends')
                  : t('profile.tabs.friends', { count: friends.length })}
              </TabsTrigger>
            )}
            <TabsTrigger value="servers" data-tab="servers">
              {servers === undefined
                ? t('dmProfilePanel.mutualServers')
                : t('profile.tabs.servers', { count: servers.length })}
            </TabsTrigger>
          </>
        )}
      </TabsList>

      <TabsContent value="activity" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <ProfileActivity
          userId={user.id}
          empty={
            <Empty icon={<Gamepad2 aria-hidden="true" />}>
              {isMine ? t('profile.noActivityOwn') : t('profile.noActivity')}
            </Empty>
          }
        />
      </TabsContent>

      {isMine ? null : (
        <>
          <TabsContent value="friends" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {list(
              friends && friends.length > 0 ? (
                <ul className="flex flex-col gap-0.5 p-2">
                  {friends.map((friend) => (
                    <li key={friend.id}>
                      <button
                        type="button"
                        className={LIST_ROW}
                        onClick={() => {
                          onViewProfile(friend);
                        }}
                      >
                        <Avatar
                          name={friend.displayName}
                          src={friend.avatarUrl}
                          accentColor={friend.accentColor}
                          status={presenceOf(friend)}
                          size="md"
                        />
                        <span className="min-w-0 truncate font-medium text-primary">
                          {friend.displayName}
                        </span>
                        <span className="min-w-0 truncate text-sm text-muted">
                          {friend.username}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>{t('profile.noMutualFriends')}</Empty>
              ),
            )}
          </TabsContent>
          <TabsContent value="servers" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            {list(
              servers && servers.length > 0 ? (
                <ul className="flex flex-col gap-0.5 p-2">
                  {servers.map((server) => (
                    <li key={server.id}>
                      <button
                        type="button"
                        className={LIST_ROW}
                        onClick={() => {
                          onGoToServer(server.id);
                        }}
                      >
                        <Avatar name={server.name} src={server.iconUrl} shape="square" size="md" />
                        <span className="min-w-0 truncate font-medium text-primary">
                          {server.name}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty>{t('profile.noMutualServers')}</Empty>
              ),
            )}
          </TabsContent>
        </>
      )}
    </Tabs>
  );
}

/**
 * Someone's profile, large and in two columns as in Discord (October
 * 2026): on the left their card, what can be done with them and their details;
 * on the right, their activity and what you have in common. When narrow, one column, and
 * it all scrolls.
 */
export function ProfileDialog({
  user: copy,
  server,
  onClose,
}: {
  /**
   * Whatever copy of that person is at hand (the message's, the member's, the friend's).
   * It is painted with their current profile on top, and it changes while open if they
   * change it: the copy may be hours old (docs/03).
   */
  readonly user: PublicUser | null;
  /** If opened from a server: then it also shows their roles there. */
  readonly server?: Server;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['people', 'common']);
  // A mutual friend opens right here, on top of the one being viewed: that's what Discord
  // does, and whoever opened the profile doesn't need to know anything.
  const [other, setOther] = useState<{ readonly from: string; readonly user: PublicUser } | null>(
    null,
  );
  const chosen = other !== null && other.from === copy?.id ? other.user : copy;
  // Closing forgets it: whoever opened it usually leaves it mounted, and next time they open
  // the same person it has to be them, not last time's mutual friend.
  const close = () => {
    setOther(null);
    onClose();
  };
  // From a server, with their own avatar, banner and bio there (P3); a mutual friend opened on
  // top, with their usual ones.
  const user = useServerProfile(chosen === copy ? server?.id : undefined, useProfile(chosen));
  const presenceOf = usePresence();
  const openDm = useOpenDirectMessage();
  const navigate = useNavigate();
  const { data: me } = useCurrentUser();
  const closedDmText = useClosedDmText(user ?? null);
  // The dialog stays mounted from one profile to another: the failure only belongs to whoever it was tried with.
  const failure = user && openDm.variables === user.id ? openDm.error : null;
  const failureReason = dmClosedReason(failure);
  const failureId = useId();
  const friendship = useFriendshipState(user?.id ?? '');
  const blocked = friendship === 'blocked';
  const viewOther = (otherUser: PublicUser) => {
    if (copy) setOther({ from: copy.id, user: otherUser });
  };
  // The "⋯" is the same menu as right-clicking that person (docs/08, right-click menus), with
  // its confirmations; the roles and moderating, if opened from a server.
  const userMenu = useUserMenu({ server: server ?? null, onViewProfile: viewOther });

  // From a server, their nickname there rules (docs/02, nicknames), with their usual name and
  // their username below. A mutual friend opened on top doesn't belong to that server.
  const nickname = useNickname(chosen === copy ? server?.id : undefined, user?.id ?? '');

  const theme = useProfileTheme(user);

  if (!user) return null;

  const isMine = user.id === me?.id;
  const isBot = user.bot === true;
  // A bot: no presence dot, and no friendship to move (docs/12, 11.4): the message is the main thing.
  const status = shownPresence(user, presenceOf);
  const messageFirst = friendship === 'friends' || isBot;
  // The roles belong to whoever was opened from the server; a mutual friend may not be in it.
  const userServer = chosen === copy ? server : undefined;

  return (
    <Dialog
      open
      onOpenChange={(open: boolean) => {
        if (!open) close();
      }}
    >
      <DialogContent bare size="xl" className="max-w-[60rem] md:h-[min(44rem,85dvh)]">
        <DialogClose asChild>
          <IconButton
            label={t('common:actions.close')}
            tooltip={false}
            size="sm"
            className="absolute right-3 top-3 z-10 rounded-full max-md:bg-black/30 max-md:text-white max-md:backdrop-blur-sm max-md:hover:bg-black/50 max-md:hover:text-white"
          >
            <X aria-hidden="true" />
          </IconButton>
        </DialogClose>

        <div
          key={user.id}
          data-profile-media=""
          className="flex min-h-0 flex-1 flex-col overflow-y-auto md:grid md:grid-cols-[22rem_minmax(0,1fr)] md:overflow-hidden"
        >
          <ProfileThemed
            as="section"
            theme={theme}
            label={t('dmProfilePanel.profileOf', { name: nickname ?? user.displayName })}
            className="shrink-0 md:min-h-0 md:overflow-y-auto md:border-r md:border-line"
          >
            <ProfileHeader
              name={user.displayName}
              username={user.username}
              isOwn={isMine}
              avatarUrl={user.avatarUrl}
              bannerUrl={user.bannerUrl}
              color={user.accentColor === null ? null : toHex(user.accentColor)}
              status={status}
              alt={t('profile.avatarOf', { name: user.displayName })}
              pronouns={user.pronouns}
              below={<ProfileCustomStatus userId={user.id} />}
              theme={theme}
            >
              <div className="flex min-w-0 items-center gap-2">
                <DialogTitle className="truncate text-xl font-semibold">
                  {nickname ?? user.displayName}
                </DialogTitle>
                <BotTagFor user={user} />
                <SubscriberBadge flags={user.flags} />
                <OvertureBadge passNumber={user.overture} />
              </div>
              {/* With a nickname in this server, their usual name below, and then their username. */}
              {nickname === null ? null : (
                <p className="truncate text-base font-medium text-primary">{user.displayName}</p>
              )}
            </ProfileHeader>

            <div className="flex flex-col gap-4 px-5 pb-5">
              {/* Messaging yourself doesn't exist, so there are no buttons there; for someone
                  you have blocked, only the "⋯" (to unblock). If they don't let you message
                  them, it says why, and below is how to add them: never a click that does
                  nothing. */}
              {isMine ? null : (
                <div className="flex flex-col gap-2">
                  {/* As in Discord: the friendship action in the action colour (Add friend,
                      Accept; "Friend request sent", dimmed), the message in a square button
                      next to it and the "⋯". With a friend, the message is the main thing.
                      Buttons sized to fit, not edge to edge. */}
                  <div className="flex flex-wrap items-center gap-2">
                    {messageFirst ? null : <FriendshipButton user={user} />}
                    {blocked ? null : (
                      <Button
                        variant={messageFirst ? 'primary' : 'secondary'}
                        className={messageFirst ? undefined : 'w-9 px-0'}
                        aria-label={messageFirst ? undefined : t('profile.sendMessage')}
                        title={messageFirst ? undefined : t('profile.sendMessage')}
                        disabled={openDm.isPending}
                        aria-describedby={failure ? failureId : undefined}
                        onClick={() => {
                          openDm.mutate(user.id, {
                            onSuccess: (channel) => {
                              close();
                              void navigate({
                                to: '/messages/$channelId',
                                params: { channelId: channel.channelId },
                              });
                            },
                          });
                        }}
                      >
                        <MessageCircle aria-hidden="true" />
                        {messageFirst ? t('profile.sendMessage') : null}
                      </Button>
                    )}
                    <Menu>
                      <MenuTrigger asChild>
                        <Button
                          variant="secondary"
                          aria-label={t('profile.moreOptions')}
                          className="w-9 px-0"
                        >
                          <MoreHorizontal aria-hidden="true" />
                        </Button>
                      </MenuTrigger>
                      <MenuContent align="end">
                        {userMenu.optionsFor(user, nickname ?? user.displayName, {
                          inProfile: true,
                        })}
                      </MenuContent>
                    </Menu>
                  </div>
                  {failure ? (
                    <p id={failureId} role="alert" className="text-sm text-secondary text-pretty">
                      {failureReason === null ? failure.message : closedDmText(failureReason)}
                    </p>
                  ) : null}
                </div>
              )}

              <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-3.5 text-sm">
                {user.bot === true ? <BotAbout userId={user.id} /> : null}
                {user.bio ? <ProfileBio bio={user.bio} /> : null}
                <ProfileLinks links={user.profileLinks} />
                {userServer ? <ServerRoles server={userServer} user={user} /> : null}
                <ProfileDates user={user} />
                {/* Also on yours, as in Discord (docs/02, `user_notes`). */}
                <UserNote key={user.id} userId={user.id} />
              </div>
            </div>
          </ProfileThemed>

          <section className="flex min-h-80 flex-col md:min-h-0">
            <ProfileTabs
              user={user}
              isMine={isMine}
              onViewProfile={viewOther}
              onGoToServer={(guildId) => {
                close();
                void navigate({ to: '/servers/$guildId', params: { guildId } });
              }}
            />
          </section>
        </div>

        {userMenu.menu}
      </DialogContent>
    </Dialog>
  );
}

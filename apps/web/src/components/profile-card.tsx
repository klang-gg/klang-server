/**
 * The profile card (docs/08, profile card): just enough to know who someone is,
 * next to where you clicked, without covering the conversation. The pieces are the full
 * profile's (the card with its banner, the badges, the roles, the dates), and from it you
 * go to the full profile or to message them.
 *
 * Everything comes from what's already in memory: it opens instantly and requests nothing.
 */
import { useProfile, usePresence, useServer } from '@klang/client/gateway-store';
import type { PublicUser } from '@klang/shared';
import { Button, Popover, PopoverAnchor, PopoverContent } from '@klang/ui';
import { MessageCircle } from '@klang/ui/icons';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { Pencil } from 'lucide-react';
import { useId, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { shownPresence } from '../lib/bots.js';
import { useOpenDirectMessage } from '../lib/conversations.js';
import { dmClosedReason, useFriendshipState } from '../lib/friendship.js';
import { openServerProfileEditor, useServerProfile } from '../lib/guild-profile.js';
import { useNickname } from '../lib/nicknames.js';
import { closeProfileCard, useProfileCard, type OpenProfileCard } from '../lib/profile-card.js';
import { useCurrentUser } from '../lib/session.js';
import { openSettings } from '../lib/subscription.js';

import { ProfileGame } from './activity.js';
import { BotAbout } from './bot-about.js';
import { BotTagFor } from './bot-tag.js';
import { ProfileCustomStatus } from './custom-status.js';
import { FriendshipButton, useClosedDmText } from './friendship.js';
import { OvertureBadge } from './overture.js';
import {
  ProfileBio,
  ProfileDates,
  ProfileLinks,
  ProfileThemed,
  SubscriberBadge,
  ServerRoles,
  ProfileHeader,
  toHex,
  useProfileTheme,
} from './profile-dialog.js';

/** The roles that fit in the card; the rest, in "+N". */
const CARD_ROLE_LIMIT = 6;

/** The app's only card, in the frame: whichever has been opened, next to what was clicked. */
export function ActiveProfileCard() {
  const card = useProfileCard((state) => state.open);
  const path = useRouterState({ select: (state) => state.location.pathname });
  // Going somewhere else (messaging them, a link) closes it: what was clicked is no longer in sight.
  if (card?.route !== path) return null;
  return <CardPopover key={`${card.user.id}:${card.route}`} card={card} />;
}

function CardPopover({ card }: { readonly card: OpenProfileCard }) {
  const { t } = useTranslation('people');
  const { anchor } = card;
  // It hooks onto what was clicked while it's still on the page; if the list removes it when
  // scrolling (it's virtualized), it stays where it was instead of jumping to the corner.
  const virtual = useMemo(() => {
    let last = anchor.getBoundingClientRect();
    return {
      current: {
        getBoundingClientRect: () => {
          if (anchor.isConnected) last = anchor.getBoundingClientRect();
          return last;
        },
      },
    };
  }, [anchor]);
  // Opened from a server, with their own avatar, banner and bio there (P3).
  const user = useServerProfile(card.guildId, useProfile(card.user));

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) closeProfileCard();
      }}
    >
      <PopoverAnchor virtualRef={virtual} />
      <PopoverContent
        side="right"
        align="start"
        sideOffset={12}
        label={t('dmProfilePanel.profileOf', { name: user.displayName })}
        // Clicking again what opened it closes it (`useOpenProfile`): that click doesn't count
        // as "outside", or it would close here and open again there.
        onInteractOutside={(event) => {
          if (event.target instanceof Node && anchor.contains(event.target)) {
            event.preventDefault();
          }
        }}
        // On close, focus goes back to what opened it, if it's still there. Unless another one
        // has been opened (clicking another person with this one open): that focus would land
        // outside the new one and close it at once.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (useProfileCard.getState().open !== null) return;
          if (anchor.isConnected) anchor.focus({ preventScroll: true });
        }}
        // As tall as its content: only if that doesn't fit in the window does it scroll inside.
        className="flex max-h-[var(--radix-popover-content-available-height)] w-[18.75rem] flex-col overflow-y-auto"
      >
        <CardBody user={user} card={card} />
      </PopoverContent>
    </Popover>
  );
}

function CardBody({ user, card }: { readonly user: PublicUser; readonly card: OpenProfileCard }) {
  const { t } = useTranslation('people');
  const presenceOf = usePresence();
  const server = useServer(card.guildId);
  const serverId = server?.id ?? null;
  const nickname = useNickname(card.guildId, user.id);
  const { data: me } = useCurrentUser();
  const isMine = user.id === me?.id;
  const blocked = useFriendshipState(user.id) === 'blocked';
  const openDm = useOpenDirectMessage();
  const navigate = useNavigate();
  const closedDmText = useClosedDmText(user);
  const reason = dmClosedReason(openDm.error);
  const errorId = useId();
  const theme = useProfileTheme(user);

  const viewFull = (): void => {
    closeProfileCard();
    card.openFull();
  };

  return (
    <ProfileThemed theme={theme} className="flex min-h-full flex-col">
      <ProfileHeader
        name={user.displayName}
        username={user.username}
        isOwn={isMine}
        avatarUrl={user.avatarUrl}
        bannerUrl={user.bannerUrl}
        color={user.accentColor === null ? null : toHex(user.accentColor)}
        status={shownPresence(user, presenceOf)}
        alt={t('profile.avatarOf', { name: user.displayName })}
        avatarAction={{ label: t('dmProfilePanel.viewFullProfile'), onClick: viewFull }}
        pronouns={user.pronouns}
        below={<ProfileCustomStatus userId={user.id} />}
        theme={theme}
      >
        <div className="flex min-w-0 items-center gap-2">
          {/* The name and the avatar lead to the full profile, as in Discord. */}
          <h2 className="min-w-0 truncate text-xl font-semibold">
            <button
              type="button"
              onClick={viewFull}
              className="max-w-full truncate rounded-sm outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
            >
              {nickname ?? user.displayName}
            </button>
          </h2>
          <BotTagFor user={user} />
          <SubscriberBadge flags={user.flags} />
          <OvertureBadge passNumber={user.overture} />
        </div>
        {nickname === null ? null : (
          <p className="truncate text-base font-medium text-primary">{user.displayName}</p>
        )}
      </ProfileHeader>

      <div className="flex flex-col gap-3 px-4 pb-4">
        <div className="flex flex-col gap-2.5 rounded-card bg-surface-raised p-3 text-sm">
          <ProfileGame userId={user.id} />
          {user.bot === true ? <BotAbout userId={user.id} lines={3} /> : null}
          {user.bio ? <ProfileBio bio={user.bio} onViewFull={viewFull} /> : null}
          <ProfileLinks links={user.profileLinks} />
          {server ? <ServerRoles server={server} user={user} max={CARD_ROLE_LIMIT} /> : null}
          <ProfileDates user={user} />
        </div>

        {/* Messaging yourself doesn't exist: on yours, edit it. Someone you've blocked, nothing
            (unblocking is in their menu). If they don't let you message them, it says why. */}
        {isMine ? (
          <div className="flex flex-col gap-1">
            <Button
              variant="secondary"
              className="w-full"
              onClick={() => {
                closeProfileCard();
                openSettings('profile');
              }}
            >
              <Pencil aria-hidden="true" />
              {t('card.editProfile')}
            </Button>
            {/* Opened inside a server: how you look in that one (P3). */}
            {serverId === null ? null : (
              <Button
                variant="ghost"
                className="w-full"
                onClick={() => {
                  closeProfileCard();
                  openServerProfileEditor(serverId);
                }}
              >
                {t('card.editServerProfile')}
              </Button>
            )}
          </div>
        ) : blocked ? null : (
          <div className="flex flex-col gap-2">
            <Button
              className="w-full"
              disabled={openDm.isPending}
              aria-describedby={openDm.error ? errorId : undefined}
              onClick={() => {
                openDm.mutate(user.id, {
                  onSuccess: (channel) => {
                    closeProfileCard();
                    void navigate({
                      to: '/messages/$channelId',
                      params: { channelId: channel.channelId },
                    });
                  },
                });
              }}
            >
              <MessageCircle aria-hidden="true" />
              {t('profile.sendMessage')}
            </Button>
            {openDm.error ? (
              <p id={errorId} role="alert" className="text-sm text-secondary text-pretty">
                {reason === null ? openDm.error.message : closedDmText(reason)}
              </p>
            ) : null}
            {/* If the reason is the friendship, how to ask for it, right here: never a notice
                with no way out. */}
            {reason === 'friendsOnly' || reason === 'mutualServer' ? (
              <FriendshipButton user={user} />
            ) : null}
          </div>
        )}
      </div>
    </ProfileThemed>
  );
}

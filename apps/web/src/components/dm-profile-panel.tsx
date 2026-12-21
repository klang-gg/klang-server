/**
 * The other person's profile in a DM's right column (October 2026),
 * as in Discord: in a group that column is who's there; in a DM, who you're talking to. The
 * pieces are the usual profile's (the card with its banner, the badge), and at the bottom,
 * "View full profile" opens the dialog.
 */
import { useProfile, usePresence } from '@klang/client/gateway-store';
import type { PublicUser } from '@klang/shared';
import { Avatar, Button, PresenceName, Presence, Skeleton, cn } from '@klang/ui';
import { ChevronDown } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { shownPresence } from '../lib/bots.js';
import { useMutuals } from '../lib/mutuals.js';

import { ProfileGame } from './activity.js';
import { BotAbout } from './bot-about.js';
import { BotTagFor } from './bot-tag.js';
import { ProfileCustomStatus } from './custom-status.js';
import { FriendshipRow } from './friendship.js';
import { OvertureBadge } from './overture.js';
import {
  ProfileBio,
  ProfileDates,
  ProfileLinks,
  ProfileThemed,
  SubscriberBadge,
  ProfileHeader,
  toHex,
  useProfileTheme,
} from './profile-dialog.js';
import { UserNote } from './user-note.js';

/** A list that opens and closes, with its number in sight: "Mutual servers — 3". */
function Collapsible({
  title,
  count,
  loading,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly loading: boolean;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const empty = !loading && count === 0;

  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        disabled={loading || empty}
        onClick={() => {
          setOpen((value) => !value);
        }}
        className="flex h-10 w-full items-center gap-2 rounded-ui px-3 text-left text-sm font-medium text-secondary outline-none transition-colors duration-150 ease-out hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover disabled:hover:bg-transparent disabled:hover:text-secondary"
      >
        <span className="flex-1">
          {title}{' '}
          {loading ? null : (
            <span data-tabular className="text-muted">
              — {count}
            </span>
          )}
        </span>
        {loading ? (
          <Skeleton className="h-3 w-6" />
        ) : empty ? null : (
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-4 text-muted transition-transform duration-150 ease-out',
              open && 'rotate-180',
            )}
          />
        )}
      </button>
      {open ? (
        <ul className="flex animate-[fade-in_140ms_var(--ease-out)] flex-col gap-px pb-1">
          {children}
        </ul>
      ) : null}
    </section>
  );
}

export function DmProfilePanel({
  user: snapshot,
  onViewProfile,
}: {
  readonly user: PublicUser;
  /** Opens the full profile (the dialog), of this person or of a mutual friend. */
  readonly onViewProfile: (user: PublicUser) => void;
}) {
  // With their current profile: if their name, avatar or banner changes, it shows at once
  // (USER_PROFILE_UPDATE, docs/03).
  const { t } = useTranslation('people');
  const user = useProfile(snapshot);
  const presenceOf = usePresence();
  const navigate = useNavigate();
  const mutual = useMutuals(user.id);
  const isBot = user.bot === true;
  // A bot: no presence (docs/08, "The BOT tag"), no friends and no friendship row.
  const status = shownPresence(user, presenceOf);
  const theme = useProfileTheme(user);

  const rowClass =
    'flex h-10 w-full items-center gap-2.5 rounded-ui px-3 text-left text-base outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover';

  return (
    <ProfileThemed
      as="aside"
      theme={theme}
      scrollsInside
      label={t('dmProfilePanel.profileOf', { name: user.displayName })}
      className="flex w-profile shrink-0 flex-col border-l border-line bg-surface-base max-lg:absolute max-lg:bottom-0 max-lg:right-0 max-lg:top-14 max-lg:z-20 max-lg:animate-[fade-in_160ms_var(--ease-out)] max-lg:shadow-overlay max-sm:left-0 max-sm:w-auto"
    >
      <div className="min-h-0 flex-1 overflow-y-auto" style={theme?.backgroundStyle}>
        <ProfileHeader
          name={user.displayName}
          username={user.username}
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
            <h2 className="truncate text-xl font-semibold">{user.displayName}</h2>
            <BotTagFor user={user} />
            <SubscriberBadge flags={user.flags} />
            <OvertureBadge passNumber={user.overture} />
          </div>
        </ProfileHeader>

        <div className="flex flex-col gap-3 px-4 pb-4">
          <div className="flex flex-col gap-3 rounded-card bg-surface-raised p-4 text-sm shadow-raised">
            {status === undefined ? null : (
              <p className="flex items-center gap-2 text-secondary">
                <Presence status={status} />
                <PresenceName status={status} />
              </p>
            )}
            <ProfileGame userId={user.id} />
            {isBot ? <BotAbout userId={user.id} /> : null}
            {user.bio ? <ProfileBio bio={user.bio} /> : null}
            <ProfileLinks links={user.profileLinks} />
            <ProfileDates user={user} />
            <UserNote key={user.id} userId={user.id} />
          </div>

          <div className="rounded-card bg-surface-raised p-1 shadow-raised">
            {mutual.isError ? (
              <p className="px-3 py-2.5 text-sm text-muted">{t('dmProfilePanel.mutualError')}</p>
            ) : (
              <>
                <Collapsible
                  title={t('dmProfilePanel.mutualServers')}
                  count={mutual.data?.mutualGuilds.length ?? 0}
                  loading={mutual.isPending}
                >
                  {mutual.data?.mutualGuilds.map((server) => (
                    <li key={server.id}>
                      <button
                        type="button"
                        className={rowClass}
                        onClick={() => {
                          void navigate({
                            to: '/servers/$guildId',
                            params: { guildId: server.id },
                          });
                        }}
                      >
                        <Avatar name={server.name} src={server.iconUrl} shape="square" size="sm" />
                        <span className="min-w-0 flex-1 truncate">{server.name}</span>
                      </button>
                    </li>
                  ))}
                </Collapsible>
                {isBot ? null : <div aria-hidden="true" className="mx-3 h-px bg-line" />}
                {isBot ? null : (
                  <Collapsible
                    title={t('dmProfilePanel.mutualFriends')}
                    count={mutual.data?.mutualFriends.length ?? 0}
                    loading={mutual.isPending}
                  >
                    {mutual.data?.mutualFriends.map((friend) => (
                      <li key={friend.id}>
                        <button
                          type="button"
                          className={rowClass}
                          onClick={() => {
                            onViewProfile(friend);
                          }}
                        >
                          <Avatar
                            name={friend.displayName}
                            src={friend.avatarUrl}
                            accentColor={friend.accentColor}
                            status={presenceOf(friend)}
                            size="sm"
                          />
                          <span className="min-w-0 flex-1 truncate">{friend.displayName}</span>
                        </button>
                      </li>
                    ))}
                  </Collapsible>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-line p-3">
        {/* Add them without leaving the DM; if you're already friends, "Friends since" says so. */}
        {isBot ? null : <FriendshipRow user={user} />}
        <Button
          variant="secondary"
          className="w-full"
          onClick={() => {
            onViewProfile(user);
          }}
        >
          {t('dmProfilePanel.viewFullProfile')}
        </Button>
      </div>
    </ProfileThemed>
  );
}

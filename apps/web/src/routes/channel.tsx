import {
  GROUP_MAX_MEMBERS,
  normalizeSearchText,
  type Message,
  type PublicUser,
} from '@klang/shared';
import {
  Avatar,
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  PresenceName,
  cn,
  onRightClick,
} from '@klang/ui';
import { ArrowLeft, Pencil, UserRound, UserRoundPlus, Users } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import { DoorOpen, Image, MoreHorizontal, UserRoundMinus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UserGameLine } from '../components/activity.js';
import { BotTag, isVerifiedBot } from '../components/bot-tag.js';
import { CallButtons, CallPanel } from '../components/call.js';
import {
  Conversation,
  type MentionContext,
  type ConversationPermissions,
} from '../components/conversation.js';
import { DmProfilePanel } from '../components/dm-profile-panel.js';
import { ClosedDmNotice } from '../components/friendship.js';
import { useLeaveOrClose } from '../components/leave-or-close.js';
import { LiveAvatar, LiveName } from '../components/live-profile.js';
import { MessageRequestBar } from '../components/message-requests.js';
import { MessageSearch, type SearchableUser } from '../components/message-search.js';
import { PinnedMessagesButton, usePinConfirmation } from '../components/pinned-messages.js';
import { ProfileDialog } from '../components/profile-dialog.js';
import { SearchResults } from '../components/search-results.js';
import { DIMMED, DIMMED_NAME } from '../components/server-members.js';
import { useUserMenu } from '../components/user-menu.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import type { ApiRequestError } from '../lib/api.js';
import { uploadGroupIcon } from '../lib/avatar.js';
import {
  useAddRecipient,
  usePrivateChannel,
  useRemoveRecipient,
  useRenameGroup,
} from '../lib/conversations.js';
import { dmClosedReason } from '../lib/friendship.js';
import { useNow } from '../lib/games.js';
import type { PrivateChannel } from '../lib/gateway-store.js';
import {
  inRequests,
  selectRelationships,
  selectStatus,
  selectUser,
  useGatewayStore,
  usePresence,
} from '../lib/gateway-store.js';
import { jumpToMessage } from '../lib/notifications.js';
import { useFeatureLimit } from '../lib/platform-moderation.js';
import { useOpenProfile, type OpenProfile } from '../lib/profile-card.js';
import { closeSearch, hideSearchResults, usePlaceSearch } from '../lib/search.js';
import type { MentionCandidate } from '../lib/suggestions.js';
import { channelRoute } from '../router.js';

/**
 * The beginning of the conversation.
 *
 * With four messages, the column is left with six hundred pixels of nothing above and
 * the app looks broken. This is what goes there: who's on the other side, since
 * when, and what you can do with that person. It only shows up when you've really
 * reached the beginning, not while there are pages left to load backwards.
 */
function ConversationStart({
  conversation,
  onViewProfile,
}: {
  readonly conversation: PrivateChannel;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useTranslation('chat');
  const other = conversation.recipients[0];
  const isGroup = conversation.type === 'group';
  const title =
    conversation.name ?? conversation.recipients.map((user) => user.displayName).join(', ');

  return (
    <div className="flex animate-[rise-in_400ms_var(--ease-out)_both] flex-col items-start gap-4 px-4 pb-4 pt-12">
      <Avatar
        name={title}
        src={isGroup ? conversation.iconUrl : other?.avatarUrl}
        accentColor={isGroup ? null : other?.accentColor}
        shape={isGroup ? 'square' : 'round'}
        size="xl"
        animate="always"
        alt={t('private.avatarOf', { title })}
      />

      <div className="flex flex-col gap-1.5">
        <h2 className="text-3xl font-semibold">{title}</h2>
        {isGroup ? null : <p className="text-lg text-secondary">{other?.username}</p>}
        <p className="max-w-prose pt-1 text-base text-secondary">
          {isGroup ? (
            <SafeTrans
              t={t}
              i18nKey="private.groupBeginning"
              count={conversation.recipients.length + 1}
              values={{ title }}
              components={{ strong: <strong className="font-semibold text-primary" /> }}
            />
          ) : (
            <SafeTrans
              t={t}
              i18nKey="private.dmBeginning"
              values={{ name: other?.displayName ?? t('private.thisPerson') }}
              components={{ strong: <strong className="font-semibold text-primary" /> }}
            />
          )}
        </p>
      </div>

      {isGroup || !other ? null : (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            onViewProfile(other);
          }}
        >
          {t('private.viewProfile')}
        </Button>
      )}
    </div>
  );
}

/**
 * What you can do with a group from its header.
 *
 * Anyone can rename it: they're groups of friends, not servers with a hierarchy.
 * Leaving too, with confirmation (`useLeaveOrClose`), and for whoever leaves, the
 * conversation disappears from the list.
 */
function GroupActions({
  channelId,
  name,
  onRename,
}: {
  readonly channelId: string;
  readonly name: string | null;
  readonly onRename: () => void;
}) {
  const { t } = useTranslation('chat');
  const leave = useLeaveOrClose();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const changeIcon = async (file: File): Promise<void> => {
    setUploading(true);
    try {
      await uploadGroupIcon(channelId, file);
    } finally {
      setUploading(false);
    }
  };

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void changeIcon(file);
          event.target.value = '';
        }}
      />

      <Menu>
        <MenuTrigger asChild>
          <IconButton tooltip={false} label={t('private.groupOptions')} disabled={uploading}>
            <MoreHorizontal aria-hidden="true" />
          </IconButton>
        </MenuTrigger>
        <MenuContent>
          <MenuLabel>{t('private.group')}</MenuLabel>
          <MenuItem onSelect={onRename}>
            <Pencil aria-hidden="true" />
            {name === null ? t('private.nameGroup') : t('private.rename')}
          </MenuItem>
          <MenuItem
            onSelect={() => {
              fileInputRef.current?.click();
            }}
          >
            <Image aria-hidden="true" />
            {t('private.changeIcon')}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            danger
            onSelect={() => {
              leave.request(channelId);
            }}
          >
            <DoorOpen aria-hidden="true" />
            {t('private.leaveGroup')}
          </MenuItem>
        </MenuContent>
      </Menu>
      {leave.dialog}
    </>
  );
}

/**
 * Who's in the conversation, split into online and offline.
 *
 * Offline people are dimmed: they're still there, but they won't answer now, and
 * that's what you come here to check.
 */
function MemberPanel({
  channelId,
  onViewProfile,
  onMenu,
}: {
  readonly channelId: string;
  readonly onViewProfile: OpenProfile;
  /** Right-clicking someone: their menu (the same as in the rest of the app). */
  readonly onMenu: (person: PublicUser, x: number, y: number) => void;
}) {
  const { t } = useTranslation('chat');
  const conversation = usePrivateChannel(channelId);
  const me = useGatewayStore(selectUser);
  const relationships = useGatewayStore(selectRelationships);
  const presenceOf = usePresence();

  const addRecipient = useAddRecipient(channelId);
  const removeRecipient = useRemoveRecipient(channelId);

  const people = [...(me ? [me] : []), ...(conversation?.recipients ?? [])];
  const isGroup = conversation?.type === 'group';
  const isOwner = isGroup && conversation.ownerId === me?.id;

  // Only people not already inside are offered: the API would reject it anyway, but
  // showing options that don't work is wasting people's time.
  const inside = new Set(people.map((person) => person.id));
  const invitable = relationships.filter(
    (item) => item.type === 'friend' && !inside.has(item.user.id),
  );

  const full = people.length >= GROUP_MAX_MEMBERS;

  const online = people.filter((person) => {
    const status = presenceOf(person);
    return status !== 'offline' && status !== 'invisible';
  });
  const offline = people.filter((person) => !online.includes(person));

  const row = (person: PublicUser, dimmed: boolean) => (
    <li
      key={person.id}
      {...onRightClick((x, y) => {
        onMenu(person, x, y);
      })}
      data-animates-images
      className="reveal group/user flex h-11 items-center gap-1 rounded-ui pr-1 transition-colors duration-150 ease-out hover:bg-surface-raised data-menu-open:bg-surface-raised"
    >
      <button
        type="button"
        onClick={(event) => {
          onViewProfile(person, event.currentTarget);
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-ui px-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        {/* Offline, dimmed like a server's list: the face at half, the name in muted. */}
        <span className={cn('shrink-0', dimmed && DIMMED)}>
          <Avatar
            name={person.displayName}
            src={person.avatarUrl}
            accentColor={person.accentColor}
            status={presenceOf(person)}
          />
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className={cn('block truncate text-base font-medium', dimmed && DIMMED_NAME)}>
            {person.displayName}
          </span>
          <UserGameLine userId={person.id} />
        </span>
        {isGroup && conversation.ownerId === person.id ? (
          <span className="shrink-0 text-2xs font-medium text-muted">{t('private.owner')}</span>
        ) : null}
      </button>

      {/* Removing someone is up to the owner; leaving, up to each person. */}
      {isOwner && person.id !== me.id ? (
        <IconButton
          label={t('private.removeFromGroup', { name: person.displayName })}
          size="xs"
          className="revealable"
          disabled={removeRecipient.isPending}
          onClick={() => {
            removeRecipient.mutate(person.id);
          }}
        >
          <UserRoundMinus aria-hidden="true" />
        </IconButton>
      ) : null}
    </li>
  );

  return (
    <aside
      aria-label={t('private.peopleInConversation')}
      className="flex w-members shrink-0 flex-col gap-4 overflow-y-auto border-l border-line bg-surface-base p-3 max-lg:absolute max-lg:bottom-0 max-lg:right-0 max-lg:top-14 max-lg:z-20 max-lg:animate-[fade-in_160ms_var(--ease-out)] max-lg:shadow-overlay"
    >
      {online.length > 0 ? (
        <section>
          <h2 className="px-2 pb-1 text-xs font-medium text-muted">
            {t('private.online')} <span data-tabular>— {online.length}</span>
          </h2>
          <ul className="flex flex-col gap-0.5">{online.map((p) => row(p, false))}</ul>
        </section>
      ) : null}

      {offline.length > 0 ? (
        <section>
          <h2 className="px-2 pb-1 text-xs font-medium text-muted">
            {t('private.offline')} <span data-tabular>— {offline.length}</span>
          </h2>
          <ul className="flex flex-col gap-0.5">{offline.map((p) => row(p, true))}</ul>
        </section>
      ) : null}

      {isGroup ? (
        <div className="border-t border-line pt-3">
          {full ? (
            <p className="px-2 text-sm text-muted">
              {t('private.groupFull', { count: GROUP_MAX_MEMBERS })}
            </p>
          ) : invitable.length === 0 ? (
            <p className="px-2 text-sm text-muted">{t('private.allInside')}</p>
          ) : (
            <Menu>
              <MenuTrigger asChild>
                <button
                  type="button"
                  disabled={addRecipient.isPending}
                  className="flex h-10 w-full items-center gap-2.5 rounded-ui px-2 text-base text-secondary outline-none transition-colors duration-150 ease-out hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover"
                >
                  <span className="flex size-8 items-center justify-center rounded-full border border-dashed border-line-strong/60">
                    <UserRoundPlus aria-hidden="true" className="size-4" />
                  </span>
                  {t('private.addSomeone')}
                </button>
              </MenuTrigger>
              <MenuContent align="start">
                <MenuLabel>{t('private.yourFriends')}</MenuLabel>
                {invitable.map((item) => (
                  <MenuItem
                    key={item.user.id}
                    onSelect={() => {
                      addRecipient.mutate(item.user.id);
                    }}
                  >
                    <LiveAvatar user={item.user} size="xs" />
                    <LiveName user={item.user} />
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          )}

          {addRecipient.isError ? (
            <p role="alert" className="px-2 pt-1 text-sm text-danger-text">
              {t('private.addFailed')}
            </p>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

/** With a narrow window, the right panel covers the conversation: it starts closed. */
function hasRoomForPanel(): boolean {
  return typeof window === 'undefined' || window.matchMedia('(min-width: 1024px)').matches;
}

/** In DMs and groups everything is allowed, pinning included: no roles limit it (docs/04). */
const PRIVATE_PERMISSIONS: ConversationPermissions = {
  canSend: true,
  canAttach: true,
  canReact: true,
  canManage: false,
  canPin: true,
};

/**
 * With a limit on direct messages (docs/02, limiting features), the same conversation read-only:
 * no writing, reacting nor pinning, and the composer says why. The API decides anyway.
 */
function usePrivatePermissions(): ConversationPermissions {
  const now = useNow();
  const limit = useFeatureLimit('direct_messages', now);
  return useMemo(
    () =>
      limit
        ? {
            ...PRIVATE_PERMISSIONS,
            canSend: false,
            canReact: false,
            canPin: false,
            featureLimit: limit,
          }
        : PRIVATE_PERMISSIONS,
    [limit],
  );
}

/**
 * A DM or a group: its header, its beginning and its right column, on top of the
 * shared conversation.
 *
 * The column is different in each, because what's useful differs: in a DM, the other person's
 * profile; in a group, who's there. While a search is open, its results take that same
 * column, and closing it brings back what was there.
 */
export function Channel() {
  const { t } = useTranslation(['chat', 'search']);
  const { channelId } = channelRoute.useParams();
  const conversation = usePrivateChannel(channelId);
  const renameGroup = useRenameGroup(channelId);
  const me = useGatewayStore(selectUser);
  const presenceOf = usePresence();

  const [showPanel, setShowPanel] = useState(hasRoomForPanel);
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState('');
  const [showPinned, setShowPinned] = useState(false);
  const privatePermissions = usePrivatePermissions();

  const guildId = conversation?.guildId ?? '';
  const search = usePlaceSearch(guildId);

  // If the conversation disappears —you leave a group, or get removed— staying here is
  // looking at a dead screen. It waits until the session is ready.
  const status = useGatewayStore(selectStatus);
  const navigate = useNavigate();
  useEffect(() => {
    if (status === 'ready' && conversation === null) void navigate({ to: '/messages' });
  }, [status, conversation, navigate]);

  // Clicking someone opens their card next to what was clicked; from a menu, their full profile.
  const onViewProfile = useOpenProfile(setProfile);
  const botDmGuild =
    conversation?.type === 'dm' && conversation.recipients[0]?.bot === true
      ? conversation.guildId
      : null;
  const botDmPlace = useMemo(
    () => (botDmGuild === null ? undefined : { guildId: botDmGuild, channelId }),
    [botDmGuild, channelId],
  );
  const {
    open: openUserMenu,
    menu: userMenu,
    optionsFor,
  } = useUserMenu({
    group:
      conversation?.type === 'group' ? { channelId, ownerId: conversation.ownerId } : undefined,
    // In the DM with a bot, its user commands (right click › Apps) are used here.
    commands: botDmPlace,
    onViewProfile,
  });

  const people = useMemo(
    () => [...(me ? [me] : []), ...(conversation?.recipients ?? [])],
    [me, conversation],
  );

  const mentions = useMemo<MentionContext>(
    () => ({
      user: (id) => {
        const person = people.find((p) => p.id === id);
        return person ? { name: person.displayName, color: null, user: person } : null;
      },
      role: () => null,
      myRoles: [],
    }),
    [people],
  );

  const nameOf = useCallback(
    (userId: string) => people.find((p) => p.id === userId)?.displayName ?? t('private.someone'),
    [people, t],
  );
  const noColor = useCallback(() => null, []);

  /** In a DM or a group you can only mention who's inside. */
  const findCandidates = useCallback(
    (query: string): Promise<MentionCandidate[]> => {
      const q = query.toLowerCase();
      return Promise.resolve(
        (conversation?.recipients ?? [])
          .filter(
            (p) =>
              p.displayName.toLowerCase().startsWith(q) || p.username.toLowerCase().startsWith(q),
          )
          .map((p): MentionCandidate => ({
            kind: 'user' as const,
            id: p.id,
            name: p.displayName,
            detail: p.username,
            avatarUrl: p.avatarUrl,
            accentColor: p.accentColor,
            ...(p.bot === true ? { bot: true } : {}),
          })),
      );
    },
    [conversation],
  );

  /** In the search's `de:` and `menciona:`, who's inside (you too). */
  const findPeople = useCallback(
    (query: string): Promise<readonly SearchableUser[]> => {
      const q = normalizeSearchText(query.replace(/^@/u, ''));
      return Promise.resolve(
        people
          .filter(
            (p) =>
              normalizeSearchText(p.displayName).startsWith(q) ||
              normalizeSearchText(p.username).startsWith(q),
          )
          .map((p): SearchableUser => ({
            id: p.id,
            name: p.displayName,
            username: p.username,
            avatarUrl: p.avatarUrl,
            accentColor: p.accentColor,
          })),
      );
    },
    [people],
  );

  /** Go to a message (from the search or the pinned ones): the usual jump, with a flash. */
  const goToMessage = useCallback(
    (message: Message) => {
      setShowPinned(false);
      jumpToMessage(channelId, message.id);
      // When narrow, the results cover the conversation: they're hidden (still there).
      if (!hasRoomForPanel()) hideSearchResults(guildId);
    },
    [channelId, guildId],
  );

  const other = conversation?.recipients[0];
  const isGroup = conversation?.type === 'group';
  const kind = conversation?.type ?? 'dm';
  const unpinFromList = usePinConfirmation({
    channelId,
    scope: kind,
    mentions,
    colorOf: noColor,
  });
  // Without a name, the group is named after who's inside.
  const title =
    conversation?.name ?? conversation?.recipients.map((user) => user.displayName).join(', ') ?? '';
  // A bot: no presence (docs/08, "The BOT tag") and no calls: bots don't talk yet (docs/12, 8).
  const otherIsBot = !isGroup && other?.bot === true;
  const otherStatus = !isGroup && other && !otherIsBot ? presenceOf(other) : undefined;

  /**
   * In a DM, if a message doesn't go out because the other person doesn't accept yours (a
   * block or their "Who can send you direct messages"), it's said so and adding them
   * is offered.
   */
  const explainFailure = useCallback(
    (error: ApiRequestError) =>
      isGroup || !other || dmClosedReason(error) === null ? null : (
        <ClosedDmNotice error={error} user={other} />
      ),
    [isGroup, other],
  );

  /** The column's button: in a DM, their profile; in a group, who's there. */
  const togglePanel = (): void => {
    // With the search open, the button closes it and brings back the usual.
    if (search.open) {
      closeSearch(guildId);
      setShowPanel(true);
      return;
    }
    setShowPanel((value) => !value);
  };
  const panelVisible = showPanel && !search.open;

  const header = (
    // Tighter on the phone (below 640 px): the back arrow and four buttons left the name no
    // room at all, and it vanished.
    <header className="relative flex h-14 shrink-0 items-center gap-3 border-b border-line px-4 max-sm:gap-1 max-sm:px-2">
      <Link to="/messages" className="md:hidden">
        <IconButton label={t('private.backToList')}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
      </Link>

      {renaming ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setRenaming(false);
            renameGroup.mutate(newName.trim() === '' ? null : newName.trim());
          }}
        >
          <input
            autoFocus
            value={newName}
            maxLength={100}
            aria-label={t('private.groupName')}
            onChange={(event) => {
              setNewName(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setRenaming(false);
            }}
            className="h-9 min-w-0 max-w-sm flex-1 rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-2 ring-accent-hover/60"
          />
          <span className="shrink-0 text-xs text-muted">{t('private.emptyRemovesName')}</span>
        </form>
      ) : (
        // Picture and name are a single button: in a DM it opens their profile; in a group, who's there.
        <button
          type="button"
          aria-label={
            isGroup ? t('private.showMembers') : t('private.viewProfileOf', { name: title })
          }
          onClick={() => {
            if (isGroup) {
              closeSearch(guildId);
              setShowPanel(true);
            } else if (other) onViewProfile(other);
          }}
          className="-ml-1.5 flex min-w-0 items-center gap-3 rounded-ui py-1 pl-1.5 pr-3 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent-hover max-sm:pr-1.5"
        >
          {/* On the phone, the name without the picture, as in Discord's app: with the back
              arrow and four buttons the picture left "Luis Ro…". The line below says the
              presence the dot would. */}
          <span className="shrink-0 max-sm:hidden">
            <Avatar
              name={title}
              src={isGroup ? conversation.iconUrl : other?.avatarUrl}
              accentColor={isGroup ? null : other?.accentColor}
              shape={isGroup ? 'square' : 'round'}
              status={otherStatus}
            />
          </span>
          <span className="min-w-0 leading-tight">
            <span className="flex min-w-0 items-center gap-1.5">
              <h1 className="truncate text-base font-semibold">{title}</h1>
              {otherIsBot ? <BotTag tooltip={false} verified={isVerifiedBot(other)} /> : null}
            </span>
            <span className="block truncate text-xs text-muted">
              {isGroup ? (
                t('private.people', { count: conversation.recipients.length + 1 })
              ) : otherStatus ? (
                <PresenceName status={otherStatus} />
              ) : null}
            </span>
          </span>
        </button>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-1 max-sm:gap-0">
        {isGroup && !renaming ? (
          <GroupActions
            channelId={channelId}
            name={conversation.name}
            onRename={() => {
              setNewName(conversation.name ?? '');
              setRenaming(true);
            }}
          />
        ) : null}

        {conversation && !otherIsBot ? (
          <CallButtons guildId={conversation.guildId} channelId={channelId} />
        ) : null}

        <PinnedMessagesButton
          channelId={channelId}
          scope={kind}
          open={showPinned}
          onOpenChange={setShowPinned}
          canPin
          mentions={mentions}
          colorOf={noColor}
          onJump={goToMessage}
          onUnpin={unpinFromList.request}
        />

        <IconButton
          label={
            isGroup
              ? panelVisible
                ? t('private.hideMembers')
                : t('private.showMembers')
              : panelVisible
                ? t('private.hideProfile')
                : t('private.showProfile')
          }
          active={panelVisible}
          onClick={togglePanel}
          // On the phone, in a DM, tapping their name already opens their profile, and this
          // button took the room the name needed. Shown if the panel is open, to close it.
          className={cn(!isGroup && !panelVisible && 'max-sm:hidden')}
        >
          {isGroup ? <Users aria-hidden="true" /> : <UserRound aria-hidden="true" />}
        </IconButton>

        {conversation ? (
          <MessageSearch
            guildId={guildId}
            kind={conversation.type}
            placeholder={isGroup ? t('search:box.searchIn', { title }) : t('search:box.search')}
            searchUsers={findPeople}
            channels={null}
          />
        ) : null}
      </div>
    </header>
  );

  const panel = search.open ? (
    <SearchResults
      guildId={guildId}
      type={kind}
      channelName={() => null}
      mentions={mentions}
      colorOf={noColor}
      onJump={goToMessage}
      onClose={() => {
        closeSearch(guildId);
      }}
    />
  ) : !showPanel ? null : isGroup ? (
    <MemberPanel channelId={channelId} onViewProfile={onViewProfile} onMenu={openUserMenu} />
  ) : other ? (
    <DmProfilePanel user={other} onViewProfile={onViewProfile} />
  ) : null;

  return (
    <>
      <Conversation
        channelId={channelId}
        title={title}
        placeholder={
          title === '' ? t('private.messageConversation') : t('private.messageTo', { title })
        }
        header={
          <>
            {header}
            {conversation && inRequests(conversation) ? (
              <MessageRequestBar channel={conversation} />
            ) : null}
            {conversation ? (
              <CallPanel
                guildId={conversation.guildId}
                channelId={channelId}
                people={people}
                personOptions={optionsFor}
              />
            ) : null}
          </>
        }
        panel={panel}
        beginning={
          conversation ? (
            <ConversationStart conversation={conversation} onViewProfile={onViewProfile} />
          ) : null
        }
        permissions={privatePermissions}
        mentions={mentions}
        nameOf={nameOf}
        colorOf={noColor}
        onViewProfile={onViewProfile}
        onUserMenu={openUserMenu}
        searchCandidates={findCandidates}
        scope={kind}
        onViewPinned={() => {
          setShowPinned(true);
        }}
        explainSendError={explainFailure}
        // In the DM with a bot, its commands (docs/12, 12.4); between people, `/` is text.
        commandsIn={
          conversation?.type === 'dm' && conversation.recipients[0]?.bot === true
            ? conversation.guildId
            : undefined
        }
      />

      {unpinFromList.dialog}
      {userMenu}

      <ProfileDialog
        user={profile}
        onClose={() => {
          setProfile(null);
        }}
      />
    </>
  );
}

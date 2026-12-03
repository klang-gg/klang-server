import { Permission, normalizeSearchText, type Message } from '@klang/shared';
import { Button, IconButton, Tooltip } from '@klang/ui';
import { ArrowLeft, Users } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import { Hash, Ticket, Volume2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChannelBeginning } from '../components/channel-beginning.js';
import { useChannelContext } from '../components/channel-context.js';
import { Conversation, type ThreadActions } from '../components/conversation.js';
import {
  MessageSearch,
  type SearchableChannel,
  type SearchableUser,
} from '../components/message-search.js';
import { EmptyState } from '../components/pane.js';
import { PinnedMessagesButton, usePinConfirmation } from '../components/pinned-messages.js';
import { ProfileDialog } from '../components/profile-dialog.js';
import { SearchResults } from '../components/search-results.js';
import { ServerMembers } from '../components/server-members.js';
import { ThreadPanel } from '../components/thread-panel.js';
import { CreateThreadDialog, ThreadsButton } from '../components/threads.js';
import {
  selectStatus,
  useGatewayStore,
  useServer,
  useChannelTicket,
} from '../lib/gateway-store.js';
import { gateway } from '../lib/gateway.js';
import { rememberChannel, lastChannel } from '../lib/last-channel.js';
import { jumpToMessage } from '../lib/notifications.js';
import { closeSearch, hideSearchResults, usePlaceSearch } from '../lib/search.js';
import { entryChannel, orderedChannels, can } from '../lib/servers.js';
import { useOpenThread } from '../lib/threads.js';
import { joinVoice, useVoice } from '../lib/voice.js';
import { serverChannelRoute, serverRoute } from '../router.js';

/** With a narrow window, the members panel covers the conversation: it starts closed. */
function hasRoomForMembers(): boolean {
  return typeof window === 'undefined' || window.matchMedia('(min-width: 1024px)').matches;
}

/**
 * Entering a server without saying which channel.
 *
 * On desktop it goes straight to the landing channel: the channel list is already on the
 * left. Not on mobile, because there the list **is** this screen, and jumping to the
 * channel would leave the person no way to pick another.
 */
export function ServerHome() {
  const { t } = useTranslation('servers');
  const { guildId } = serverRoute.useParams();
  const server = useServer(guildId);
  const status = useGatewayStore(selectStatus);
  const navigate = useNavigate();

  // Where you were last time; if not, the landing one (the system channel or the first).
  const landing = server ? (lastChannel(server) ?? entryChannel(server)) : null;
  const onDesktop =
    typeof window === 'undefined' || window.matchMedia('(min-width: 768px)').matches;

  useEffect(() => {
    if (status === 'ready' && !server) {
      void navigate({ to: '/messages' });
      return;
    }
    if (landing && onDesktop) {
      void navigate({
        to: '/servers/$guildId/$channelId',
        params: { guildId, channelId: landing.id },
        replace: true,
      });
    }
  }, [status, server, landing, onDesktop, guildId, navigate]);

  if (!server || landing) return null;

  return (
    <div className="flex flex-1 items-center justify-center">
      <EmptyState title={t('channel.nothingToRead.title')} icon={Hash}>
        <p className="max-w-sm text-base text-secondary">{t('channel.nothingToRead.text')}</p>
      </EmptyState>
    </div>
  );
}

/**
 * "Join voice", in the header of a voice channel's chat: opening the chat doesn't
 * connect you (docs/05, text in voice channels), so it's offered here. Already
 * inside, or without `CONNECT`, it doesn't show.
 */
function JoinVoiceButton({
  guildId,
  channelId,
  tier,
  canJoin,
}: {
  readonly guildId: string;
  readonly channelId: string;
  readonly tier: number;
  readonly canJoin: boolean;
}) {
  const { t } = useTranslation('servers');
  const inside = useVoice((state) => state.channelId === channelId && state.connection !== 'out');
  if (inside || !canJoin) return null;
  return (
    <Button
      variant="secondary"
      size="sm"
      className="shrink-0"
      onClick={() => {
        void joinVoice(guildId, channelId, tier);
      }}
    >
      <Volume2 aria-hidden="true" />
      {/* On mobile, just the speaker: the header has no room for more. */}
      <span className="max-sm:sr-only">{t('channel.joinVoice')}</span>
    </Button>
  );
}

/**
 * A server channel: its header, its beginning and the members panel, on top of the
 * shared conversation. It works the same for a text channel as for a voice channel's
 * chat, which is the same channel (docs/05, text in voice channels).
 *
 * The right column lives outside the conversation (which is mounted from scratch when the
 * channel changes): that way the search, which takes it while open, stays whole when
 * jumping to a result in another channel, with its scroll and its pages.
 */
export function ServerChannel() {
  const { t } = useTranslation('servers');
  const { t: tChat } = useTranslation('chat');
  const { guildId, channelId } = serverChannelRoute.useParams();
  const context = useChannelContext(guildId, channelId);
  const { server, channel, members, mentions, authorColor, permissions } = context;
  const status = useGatewayStore(selectStatus);
  const navigate = useNavigate();
  const search = usePlaceSearch(guildId);

  const [showMembers, setShowMembers] = useState(hasRoomForMembers);
  const [showPinned, setShowPinned] = useState(false);
  const hasConversation = channel?.type === 'text' || channel?.type === 'voice';
  // Threads (docs/02, threads): the open one shows next to its channel; a link to a thread's id
  // (a notification, a search result) opens its channel with the thread.
  const openThread = useOpenThread((state) => state.open);
  const showThread = useOpenThread((state) => state.openThread);
  const closeThread = useOpenThread((state) => state.closeThread);
  const linkedThread = useGatewayStore((state) => (channel ? undefined : state.threads[channelId]));
  const openThreadParent = useGatewayStore((state) =>
    openThread === null ? undefined : state.threads[openThread.threadId]?.parentId,
  );
  const threadInView =
    openThread !== null && openThread.guildId === guildId && openThreadParent === channelId
      ? openThread.threadId
      : null;
  // The thread being opened: from a message, or standalone (`from: null`, the composer's +).
  const [creatingThread, setCreatingThread] = useState<{ readonly from: Message | null } | null>(
    null,
  );
  const canCreateThreads = can(channel?.permissions, Permission.CREATE_THREADS);
  const threads = useMemo<ThreadActions>(
    () => ({
      canCreate: canCreateThreads,
      onCreate: (message) => {
        setCreatingThread({ from: message });
      },
      onCreateStandalone: () => {
        setCreatingThread({ from: null });
      },
      onOpen: (threadId) => {
        showThread(guildId, threadId);
      },
    }),
    [canCreateThreads, showThread, guildId],
  );
  // A ticket looks like a ticket here too, as in the list (docs/08, tickets).
  const isTicket = useChannelTicket(channelId) !== undefined;

  /**
   * If the channel stops existing for you —it's deleted, or your access is removed, and the
   * rebuilt view arrives without it— you're sent to the server's landing. If it's the
   * server that disappears, to direct messages.
   */
  useEffect(() => {
    if (status !== 'ready') return;
    if (!server) {
      void navigate({ to: '/messages' });
      return;
    }
    // A thread's id: its channel, with the thread open.
    if (!channel && linkedThread) {
      showThread(guildId, linkedThread.id);
      void navigate({
        to: '/servers/$guildId/$channelId',
        params: { guildId, channelId: linkedThread.parentId },
        replace: true,
      });
      return;
    }
    if (channel && hasConversation) {
      // To come back here when entering the server again (last-channel.ts).
      rememberChannel(guildId, channel.id);
      return;
    }

    // A channel that isn't there may still be arriving (a link to one just opened
    // for you, whose view is on its way): it's given a moment before giving it up
    // as lost, instead of kicking anyone out over a race.
    const timer = setTimeout(() => {
      void navigate({ to: '/servers/$guildId', params: { guildId }, replace: true });
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [status, server, channel, hasConversation, guildId, navigate, linkedThread, showThread]);

  // Changing channel closes the pinned list: it belongs to the previous channel.
  useEffect(() => {
    setShowPinned(false);
  }, [channelId]);

  /** The search's `de:` and `menciona:`: what's loaded instantly, and the rest from the gateway. */
  const findPeople = useCallback(
    async (query: string): Promise<readonly SearchableUser[]> => {
      const q = normalizeSearchText(query.replace(/^@/u, ''));
      const startsWith = (text: string | null | undefined): boolean =>
        text !== null && text !== undefined && normalizeSearchText(text).startsWith(q);
      const remote = q === '' ? [] : await gateway.searchMembers(guildId, query);
      const byId = new Map([...Object.values(members), ...remote].map((m) => [m.user.id, m]));
      return [...byId.values()]
        .filter(
          (m) =>
            startsWith(m.nickname) || startsWith(m.user.displayName) || startsWith(m.user.username),
        )
        .slice(0, 8)
        .map((m): SearchableUser => ({
          id: m.user.id,
          name: m.nickname ?? m.user.displayName,
          username: m.user.username,
          avatarUrl: m.user.avatarUrl,
          accentColor: m.user.accentColor,
        }));
    },
    [members, guildId],
  );

  /** The channels for `en:`: the ones you see with a conversation (text or voice). */
  const searchableChannels = useMemo(
    () =>
      server
        ? orderedChannels(server)
            .filter((ch) => ch.type !== 'category')
            .map((ch): SearchableChannel => ({ id: ch.id, name: ch.name }))
        : [],
    [server],
  );
  const channelName = useCallback(
    (id: string) => {
      const own = server?.channels.find((ch) => ch.id === id);
      if (own) return own.name;
      // A thread's result (docs/02, threads): its channel and which thread. Read when painting
      // (the search keeps them in the store before answering), without subscribing the page.
      const thread = useGatewayStore.getState().threads[id];
      const parent = server?.channels.find((ch) => ch.id === thread?.parentId);
      return thread && parent
        ? `${parent.name} › ${tChat('threads.search.inThread', { thread: thread.name })}`
        : null;
    },
    [server, tChat],
  );

  /**
   * Go to a message from the search or the pinned ones. If it's from another channel, the
   * channel changes and the jump waits for its conversation to have the first page (the
   * usual: the `around` cursor and the flash).
   */
  const goToMessage = useCallback(
    (message: Message) => {
      setShowPinned(false);
      jumpToMessage(message.channelId, message.id);
      if (message.channelId !== channelId) {
        void navigate({
          to: '/servers/$guildId/$channelId',
          params: { guildId, channelId: message.channelId },
        });
      }
      if (!hasRoomForMembers()) hideSearchResults(guildId);
    },
    [channelId, guildId, navigate],
  );

  const unpinFromList = usePinConfirmation({
    channelId,
    scope: 'server',
    mentions,
    colorOf: authorColor,
  });

  if (!server || !channel || !hasConversation) return null;

  const isVoice = channel.type === 'voice';
  const Icon = isVoice ? Volume2 : isTicket ? Ticket : Hash;
  // A voice channel is named without the hash, as in the channel list.
  const name = isVoice ? channel.name : `#${channel.name}`;
  // The open thread takes the column, like the search: the members button isn't lit then.
  const membersVisible = showMembers && !search.open && threadInView === null;

  const header = (
    // Tighter on the phone (below 640 px), as in a DM: the gaps were what cut "general" to
    // "gene…" with room to spare.
    <header className="relative flex h-14 shrink-0 items-center gap-3 border-b border-line px-4 max-sm:gap-1.5 max-sm:px-2">
      <Link to="/servers/$guildId" params={{ guildId }} className="md:hidden">
        <IconButton label={t('channel.back')}>
          <ArrowLeft aria-hidden="true" />
        </IconButton>
      </Link>

      <Icon aria-hidden="true" className="size-5 shrink-0 text-muted" />
      <h1 className="min-w-0 shrink truncate text-base font-semibold">{channel.name}</h1>

      {channel.topic ? (
        <>
          <span aria-hidden="true" className="h-5 w-px shrink-0 bg-line max-sm:hidden" />
          {/* The whole topic in the tooltip: here it's cut if it's long. */}
          <Tooltip label={channel.topic} side="bottom">
            <p className="min-w-0 truncate text-sm text-muted max-sm:hidden">{channel.topic}</p>
          </Tooltip>
        </>
      ) : null}

      <div className="ml-auto flex shrink-0 items-center gap-1 max-sm:gap-0">
        {isVoice ? (
          <span className="mr-1">
            <JoinVoiceButton
              guildId={guildId}
              channelId={channelId}
              tier={server.tier}
              canJoin={can(channel.permissions, Permission.CONNECT)}
            />
          </span>
        ) : null}
        <ThreadsButton guildId={guildId} channel={channel} canCreate={canCreateThreads} />
        <PinnedMessagesButton
          channelId={channelId}
          scope="server"
          open={showPinned}
          onOpenChange={setShowPinned}
          canPin={permissions.canPin}
          mentions={mentions}
          colorOf={authorColor}
          onJump={goToMessage}
          onUnpin={unpinFromList.request}
        />
        <IconButton
          label={membersVisible ? t('channel.hideMembers') : t('channel.showMembers')}
          active={membersVisible}
          onClick={() => {
            // With the search or a thread open, the button closes it and brings back the members.
            if (search.open || threadInView !== null) {
              if (search.open) closeSearch(guildId);
              closeThread();
              setShowMembers(true);
              return;
            }
            setShowMembers((value) => !value);
          }}
        >
          <Users aria-hidden="true" />
        </IconButton>
        <MessageSearch
          guildId={guildId}
          kind="server"
          placeholder={t('channel.searchIn', { name: server.name })}
          searchUsers={findPeople}
          channels={searchableChannels}
        />
      </div>
    </header>
  );

  const panel =
    threadInView !== null ? (
      <ThreadPanel
        key={threadInView}
        guildId={guildId}
        threadId={threadInView}
        onClose={closeThread}
      />
    ) : search.open ? (
      <SearchResults
        guildId={guildId}
        type="server"
        channelName={channelName}
        mentions={mentions}
        colorOf={authorColor}
        onJump={goToMessage}
        onClose={() => {
          closeSearch(guildId);
        }}
      />
    ) : showMembers ? (
      <ServerMembers server={server} channelId={channelId} onViewProfile={context.onViewProfile} />
    ) : null;

  return (
    <>
      <div className="relative flex min-w-0 flex-1">
        <Conversation
          // Changing channel mounts it from scratch: draft, reply and scroll belong to
          // each channel and mustn't travel to the next one.
          key={channelId}
          channelId={channelId}
          title={name}
          placeholder={
            isVoice
              ? t('channel.messageInVoice', { name: channel.name })
              : t('channel.messageIn', { name: channel.name })
          }
          header={header}
          panel={null}
          beginning={
            <ChannelBeginning
              name={channel.name}
              topic={channel.topic}
              isVoice={isVoice}
              isTicket={isTicket}
            />
          }
          permissions={permissions}
          mentions={mentions}
          nameOf={context.nameOf}
          colorOf={authorColor}
          onViewProfile={context.onViewProfile}
          onUserMenu={context.onUserMenu}
          searchCandidates={context.searchCandidates}
          searchChannels={context.searchChannels}
          scope="server"
          onViewPinned={() => {
            setShowPinned(true);
          }}
          threads={threads}
          commandsIn={guildId}
        />
        {panel}
      </div>

      {creatingThread ? (
        <CreateThreadDialog
          guildId={guildId}
          channel={channel}
          message={creatingThread.from}
          onOpenChange={(open) => {
            if (!open) setCreatingThread(null);
          }}
        />
      ) : null}

      {unpinFromList.dialog}
      {context.userMenu}

      <ProfileDialog
        user={context.profile}
        server={server}
        onClose={() => {
          context.setProfile(null);
        }}
      />
    </>
  );
}

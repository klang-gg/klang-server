/**
 * Saved messages (docs/02, `saved_messages`; Klang 0.0.19): the inbox's "Saved" tab, with
 * the list of yours from any conversation.
 *
 * Each row is the message as it reads in search or in the pins, with where it is on top;
 * clicking it takes you to it (switching server or conversation if needed) and, on hover,
 * "Jump" and removing it show up. The list goes in pages of 25 and is virtualized,
 * like every message list: the next one is requested when nearing the end.
 */
import { conversationById, liveProfile, useGatewayStore } from '@klang/client/gateway-store';
import type { GuildMember, Message, Server } from '@klang/shared';
import { Button, IconButton, Skeleton } from '@klang/ui';
import { X } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AtSign, Hash, Star, Users, Volume2 } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import { conversationName } from '../lib/conversations.js';
import { jumpToMessage } from '../lib/notifications.js';
import { useToggleSavedMessage, useSavedMessages } from '../lib/saved-messages.js';
import { roleColor } from '../lib/servers.js';
import { senderName } from '../lib/webhooks.js';

import type { MentionContext } from './conversation.js';
import { MessageListItem } from './message-list-item.js';
import { InboxEmpty } from './notifications.js';

const NO_MEMBERS: Readonly<Record<string, GuildMember>> = {};

/**
 * How a saved message's mentions and author are read: with the roles and members of its
 * server that are already loaded (without requesting anything), or with the conversation's.
 */
function useSavedMessageMentions(message: Message): {
  readonly mentions: MentionContext;
  readonly authorColor: number | null;
  readonly server: Server | null;
} {
  const server = useGatewayStore(
    (state) => state.servers.find((s) => s.id === message.guildId) ?? null,
  );
  const members = useGatewayStore((state) => state.members[message.guildId] ?? NO_MEMBERS);
  const privateChannel = useGatewayStore((state) =>
    server ? null : conversationById(state.privateChannels, message.channelId),
  );

  const mentions = useMemo<MentionContext>(() => {
    const roles = server?.roles ?? [];
    return {
      user: (id) => {
        const member = members[id];
        if (member) {
          const user = liveProfile(member.user);
          return {
            name: member.nickname ?? user.displayName,
            color: roleColor(roles, member.roleIds),
            user,
          };
        }
        const recipient = privateChannel?.recipients.find((r) => r.id === id);
        return recipient ? { name: liveProfile(recipient).displayName, color: null } : null;
      },
      role: (id) => {
        const role = roles.find((r) => r.id === id);
        return role ? { name: role.name, color: role.color } : null;
      },
      myRoles: server?.me.roleIds ?? [],
      nickname: (id) => members[id]?.nickname ?? null,
      avatar: (id) => members[id]?.avatarUrl ?? null,
    };
  }, [server, members, privateChannel]);

  const author = message.author ? members[message.author.id] : undefined;
  return {
    mentions,
    authorColor: server && author ? roleColor(server.roles, author.roleIds) : null,
    server,
  };
}

/** Where the message is: "#general in Game Night", or the conversation. */
function MessageLocation({
  message,
  server,
}: {
  readonly message: Message;
  readonly server: Server | null;
}) {
  const { t } = useTranslation('search');
  const privateChannel = useGatewayStore((state) =>
    server ? null : conversationById(state.privateChannels, message.channelId),
  );
  const classes = 'flex min-w-0 items-center gap-1.5 pb-1.5 text-xs text-muted';

  if (server) {
    const channel = server.channels.find((c) => c.id === message.channelId);
    const isVoice = channel?.type === 'voice';
    const Icon = isVoice ? Volume2 : Hash;
    return (
      <span className={classes}>
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">
          {t('saved.place.server', {
            // A voice one is named without the hash, like in the channel list (docs/05).
            channel: channel ? (isVoice ? channel.name : `#${channel.name}`) : t('results.channel'),
            server: server.name,
          })}
        </span>
      </span>
    );
  }
  if (privateChannel) {
    const isGroup = privateChannel.type === 'group';
    const Icon = isGroup ? Users : AtSign;
    return (
      <span className={classes}>
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">
          {isGroup
            ? t('saved.place.group', { name: conversationName(privateChannel) })
            : t('saved.place.dm', { name: conversationName(privateChannel) })}
        </span>
      </span>
    );
  }
  return <span className={classes}>{t('saved.place.unknown')}</span>;
}

function SavedMessageRow({
  message,
  onJump,
  onRemove,
}: {
  readonly message: Message;
  readonly onJump: (message: Message, server: Server | null) => void;
  readonly onRemove: (message: Message) => void;
}) {
  const { t } = useTranslation('search');
  const { mentions, authorColor, server } = useSavedMessageMentions(message);
  const name = senderName(message, t('results.someone'), (id) => mentions.nickname?.(id));

  return (
    <div
      data-animates-images
      data-saved-message={message.id}
      className="reveal relative rounded-card transition-colors duration-150 ease-out focus-within:bg-surface-hover hover:bg-surface-hover"
    >
      <button
        type="button"
        aria-label={t('results.goToMessageOf', { name })}
        onClick={() => {
          onJump(message, server);
        }}
        className="block w-full rounded-card p-3 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
      >
        <MessageLocation message={message} server={server} />
        <MessageListItem message={message} mentions={mentions} authorColor={authorColor} />
      </button>
      <div className="revealable absolute right-2 top-2 flex items-center gap-0.5 rounded-ui bg-surface-overlay p-0.5 shadow-overlay">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2.5"
          tabIndex={-1}
          onClick={() => {
            onJump(message, server);
          }}
        >
          {t('saved.jump')}
        </Button>
        <IconButton
          label={t('saved.remove')}
          size="xs"
          className="rounded-[6px]"
          onClick={() => {
            onRemove(message);
          }}
        >
          <X aria-hidden="true" />
        </IconButton>
      </div>
    </div>
  );
}

/**
 * The inbox's "Saved" tab (components/inbox.tsx): the list, virtualized, with the next page
 * when nearing the end. It's requested when the tab is first shown, and from then on kept up
 * to date by the events (lib/saved-messages.ts).
 */
export function SavedMessageList({ onNavigate }: { readonly onNavigate: () => void }) {
  const { t } = useTranslation('search');
  const navigate = useNavigate();
  const list = useSavedMessages(true);
  const toggle = useToggleSavedMessage();
  const scrollRef = useRef<HTMLDivElement>(null);

  const messages = useMemo(
    () => list.data?.pages.flatMap((page) => page.saved.map((s) => s.message)) ?? [],
    [list.data],
  );

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 112,
    getItemKey: (index) => messages[index]?.id ?? index,
    overscan: 6,
  });

  // The next page, when nearing the end. Also if a whole page has come to nothing (all deleted
  // or out of your view): the list goes on, it doesn't stop there.
  const last = virtualizer.getVirtualItems().at(-1)?.index ?? 0;
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && last >= messages.length - 6) void fetchNextPage();
  }, [last, messages.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const jump = (message: Message, server: Server | null): void => {
    onNavigate();
    jumpToMessage(message.channelId, message.id);
    if (server) {
      void navigate({
        to: '/servers/$guildId/$channelId',
        params: { guildId: server.id, channelId: message.channelId },
      });
    } else {
      void navigate({ to: '/messages/$channelId', params: { channelId: message.channelId } });
    }
  };
  const remove = (message: Message): void => {
    toggle.mutate({ message, save: false });
  };

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
      {list.isPending ? (
        <div aria-hidden="true" className="flex flex-col gap-4 p-2">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex gap-3">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <div className="flex flex-1 flex-col gap-2 pt-1">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-3/4" />
              </div>
            </div>
          ))}
        </div>
      ) : list.isError ? (
        <p role="alert" className="p-3 text-sm text-danger-text">
          {t('saved.loadError')}
        </p>
      ) : messages.length === 0 && !hasNextPage ? (
        <InboxEmpty
          icon={<Star aria-hidden="true" className="size-5" />}
          title={t('saved.empty')}
          text={
            <SafeTrans
              t={t}
              i18nKey="saved.tip"
              components={{ strong: <span className="font-medium text-secondary" /> }}
            />
          }
        />
      ) : (
        <div
          role="list"
          aria-label={t('saved.title')}
          style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const message = messages[item.index];
            if (!message) return null;
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                role="listitem"
                className="absolute left-0 top-0 w-full pb-1"
                style={{ transform: `translateY(${String(item.start)}px)` }}
              >
                <SavedMessageRow message={message} onJump={jump} onRemove={remove} />
              </div>
            );
          })}
        </div>
      )}
      {isFetchingNextPage ? (
        <p className="flex h-10 items-center justify-center gap-2 text-sm text-muted">
          <span className="size-3 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
          {t('results.loadingMore')}
        </p>
      ) : null}
    </div>
  );
}

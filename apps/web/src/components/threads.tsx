/**
 * Public threads in the interface (Klang 0.0.24, docs/02 and docs/08, threads): the “N replies”
 * under a message, the notice of a standalone thread, the dialog that opens one, the channel's
 * threads list (active and inactive) and the followed threads under their channel.
 *
 * The thread itself opens in its panel (thread-panel.tsx). Every row subscribes to its own
 * thread in the store: a message in a thread repaints its number and nothing else.
 */
import {
  useChannelMentions,
  useChannelMuted,
  useChannelUnread,
  useGatewayStore,
} from '@klang/client/gateway-store';
import { useFollowingThread } from '@klang/client/thread-actions';
import { followedThreadIdsOf, messageThreadOf } from '@klang/client/threads';
import {
  THREAD_NAME_MAX_LENGTH,
  isThreadActive,
  type Message,
  type Server,
  type ServerChannel,
  type Thread,
  type ThreadList,
} from '@klang/shared';
import {
  Button,
  CountBadge,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TextAreaField,
  cn,
} from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Lock, MessagesSquare, Plus } from 'lucide-react';
import { memo, useId, useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { api } from '../lib/api.js';
import { useNow } from '../lib/games.js';
import { componentsText } from '../lib/message-components.js';
import type { OpenProfile } from '../lib/profile-card.js';
import {
  createStandaloneThread,
  createThreadFromMessage,
  refreshThreadLists,
  useActiveThreads,
  useInactiveThreads,
} from '../lib/thread-actions.js';
import { useOpenThread } from '../lib/threads.js';
import { plainMessageText } from '../lib/timestamps.js';

/** The thread of a message, as a fine subscription: only its own changes repaint it. */
export function useMessageThread(
  message: Pick<Message, 'id' | 'flags' | 'thread' | 'channelId'>,
): Thread | Message['thread'] | null {
  const known = useGatewayStore((state) => state.threads[message.id]);
  return messageThreadOf(message, known ? { [message.id]: known } : {});
}

/** A thread by its id, from the store. */
export function useThread(threadId: string | null): Thread | undefined {
  return useGatewayStore((state) => (threadId === null ? undefined : state.threads[threadId]));
}

// Whether you follow a thread: @klang/client's, shared with the phone (docs/19).
export { useFollowingThread };

/**
 * “3 replies” under a message with a thread, with the thread's name and when the last one was:
 * it opens the thread. Without replies yet, “Open thread”. Indented like the reactions.
 */
export const ThreadChip = memo(function ThreadChip({
  message,
  indent,
  onOpen,
}: {
  readonly message: Message;
  readonly indent: string;
  readonly onOpen: (threadId: string) => void;
}) {
  // Only the subscription in every row: the rest (texts, the clock) only where there's a thread,
  // which is almost never. A clock per row cost a timer for each of the thirty mounted.
  const thread = useMessageThread(message);
  if (!thread) return null;
  return <ThreadChipBody thread={thread} indent={indent} onOpen={onOpen} />;
});

function ThreadChipBody({
  thread,
  indent,
  onOpen,
}: {
  readonly thread: Pick<Thread, 'id' | 'name' | 'messageCount' | 'lastMessageId' | 'locked'>;
  readonly indent: string;
  readonly onOpen: (threadId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const now = useNow();
  const replies = thread.messageCount;
  return (
    <div className={cn('pt-1', indent)}>
      <button
        type="button"
        data-thread-chip={thread.id}
        onClick={() => {
          onOpen(thread.id);
        }}
        className="group/thread flex max-w-full items-center gap-2 rounded-ui bg-surface-raised py-1.5 pl-2.5 pr-3 text-left text-sm shadow-raised outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
      >
        <MessagesSquare aria-hidden="true" className="size-4 shrink-0 text-muted" />
        <span className="min-w-0 truncate font-semibold text-primary">{thread.name}</span>
        {thread.locked ? <Lock aria-hidden="true" className="size-3 shrink-0 text-muted" /> : null}
        <span className="shrink-0 font-medium text-secondary group-hover/thread:text-primary">
          {replies === 0 ? t('threads.chip.open') : t('threads.chip.replies', { count: replies })}
        </span>
        {replies > 0 && thread.lastMessageId !== null ? (
          <span data-tabular className="shrink-0 text-xs text-muted">
            {t('threads.chip.last', {
              time: f.timeAgo(timestampOf(thread.lastMessageId), now),
            })}
          </span>
        ) : null}
      </button>
    </div>
  );
}

/** The instant inside a snowflake (the client doesn't import the generator). */
function timestampOf(id: string): number {
  return Number(BigInt(id) >> 22n) + 1735689600000;
}

/**
 * The notice of a standalone thread in its channel: “Ana opened a thread: Saturday
 * tournament”. The name opens the thread (the current one if it's known, else the one it was
 * opened with).
 */
export function ThreadNoticeRow({
  message,
  isMine,
  time,
  nickname = null,
  onViewProfile,
  onOpen,
  actions,
}: {
  readonly message: Message;
  readonly isMine: boolean;
  readonly time: string;
  readonly nickname?: string | null;
  readonly onViewProfile: OpenProfile;
  readonly onOpen: ((threadId: string) => void) | null;
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const threadId = message.replyToId;
  const thread = useThread(threadId);
  if (message.deletedAt !== null) return null;
  const author = message.author;
  const name = thread?.name ?? message.content;
  const parts = {
    author: author ? (
      <button
        type="button"
        onClick={(event) => {
          onViewProfile(author, event.currentTarget);
        }}
        className="font-semibold text-primary outline-none hover:underline focus-visible:underline"
      />
    ) : (
      <span className="font-semibold text-primary" />
    ),
    thread:
      onOpen && threadId !== null ? (
        <button
          type="button"
          onClick={() => {
            // Known from the notice itself if it wasn't: its channel, who opened it and its
            // name; the rest arrives with the channel's list, asked for at the same time.
            if (!thread) rememberFromNotice(message, threadId);
            onOpen(threadId);
          }}
          className="font-medium text-primary underline-offset-2 outline-none hover:underline focus-visible:underline"
        />
      ) : (
        <span className="font-medium text-primary" />
      ),
  };
  return (
    <div className="reveal relative flex items-center gap-3 py-1 pl-[18px] pr-4">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center text-muted"
      >
        <MessagesSquare className="size-4" />
      </span>
      <p className="min-w-0 text-base text-secondary">
        <SafeTrans
          t={t}
          i18nKey={isMine ? 'threads.notice.yours' : 'threads.notice.fromOther'}
          values={{
            name: author ? (nickname ?? author.displayName) : t('threads.notice.someone'),
            thread: name,
          }}
          components={parts}
        />{' '}
        <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
          {time}
        </time>
      </p>
      {actions ? (
        <span className="absolute inset-y-0 right-4 flex items-center">{actions}</span>
      ) : null}
    </div>
  );
}

/**
 * A standalone thread known only by its notice: what the notice says (its channel, who opened
 * it and the name it had), and its channel's active list asked for, which brings the rest.
 */
function rememberFromNotice(notice: Message, threadId: string): void {
  useGatewayStore.getState().rememberThreads([
    {
      id: threadId,
      guildId: notice.guildId,
      parentId: notice.channelId,
      name: notice.content,
      ownerId: notice.author?.id ?? null,
      locked: false,
      messageCount: 0,
      lastMessageId: threadId,
    },
  ]);
  void api
    .get<ThreadList>(`/api/v1/channels/${notice.channelId}/threads?active=true`)
    .then((list) => {
      useGatewayStore.getState().rememberThreads(list.threads);
    })
    .catch(() => undefined);
}

/** A name from a message's text, to start the dialog with (as Discord): its first words. */
function nameFromMessage(message: Message): string {
  // A bot's v2 message: its text displays' (0.0.27).
  const source = message.content.trim() === '' ? (componentsText(message) ?? '') : message.content;
  const text = plainMessageText(source).replace(/\s+/g, ' ').trim();
  if (text.length <= 40) return text;
  const cut = text.slice(0, 40);
  const space = cut.lastIndexOf(' ');
  return `${space > 20 ? cut.slice(0, space) : cut}…`;
}

/**
 * Opening a thread: from a message (its name starts with the message's first words) or
 * standalone, with an optional first message. On success the thread opens in its panel.
 */
export function CreateThreadDialog({
  guildId,
  channel,
  message,
  onOpenChange,
}: {
  readonly guildId: string;
  readonly channel: Pick<ServerChannel, 'id' | 'name'>;
  /** The message it's born from; without it, a standalone thread. */
  readonly message: Message | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const queryClient = useQueryClient();
  const id = useId();
  const [name, setName] = useState(() => (message ? nameFromMessage(message) : ''));
  const [first, setFirst] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const trimmed = name.trim();

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (trimmed === '' || pending) return;
    setPending(true);
    setError(null);
    const created = message
      ? createThreadFromMessage(guildId, channel.id, message.id, trimmed)
      : // The first message goes like any other, through the thread's own channel.
        createStandaloneThread(guildId, channel.id, trimmed, first.trim());
    created
      .then(() => {
        refreshThreadLists(queryClient, channel.id);
        onOpenChange(false);
      })
      .catch((cause: unknown) => {
        setPending(false);
        setError(cause instanceof Error ? cause.message : t('threads.dialog.failed'));
      });
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        title={message ? t('threads.dialog.titleFromMessage') : t('threads.dialog.titleStandalone')}
        description={t('threads.dialog.description', { channel: channel.name })}
        size="sm"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={trimmed === '' || pending}>
              {t('threads.dialog.create')}
            </Button>
          </>
        }
      >
        <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${id}-name`} className="text-sm font-medium text-secondary">
              {t('threads.dialog.name')}
            </label>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={THREAD_NAME_MAX_LENGTH}
              placeholder={t('threads.dialog.namePlaceholder')}
              autoFocus
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : `${id}-error`}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </div>
          {message ? null : (
            <TextAreaField
              label={t('threads.dialog.firstMessage')}
              hint={t('threads.dialog.firstMessageHint')}
              value={first}
              rows={3}
              maxLength={4000}
              onChange={(event) => {
                setFirst(event.target.value);
              }}
            />
          )}
          {error === null ? null : (
            <p id={`${id}-error`} role="alert" className="text-sm text-danger-text">
              {error}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A row of the threads list: its name, how many replies and when the last one was. */
function ThreadListRow({
  thread,
  onOpen,
}: {
  readonly thread: Thread;
  readonly onOpen: (thread: Thread) => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const now = useNow();
  const following = useFollowingThread(thread.id);
  return (
    <li>
      <button
        type="button"
        onClick={() => {
          onOpen(thread);
        }}
        className="flex w-full items-center gap-3 rounded-card px-3 py-2.5 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover"
      >
        <MessagesSquare aria-hidden="true" className="size-4 shrink-0 text-muted" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-base font-semibold text-primary">
              {thread.name}
            </span>
            {thread.locked ? (
              <Lock aria-label={t('threads.locked')} className="size-3 shrink-0 text-muted" />
            ) : null}
          </span>
          <span className="flex items-center gap-2 text-sm text-muted">
            <span>{t('threads.chip.replies', { count: thread.messageCount })}</span>
            {thread.lastMessageId === null ? null : (
              <span data-tabular>{f.timeAgo(timestampOf(thread.lastMessageId), now)}</span>
            )}
          </span>
        </span>
        {following ? (
          <span className="shrink-0 rounded-full bg-surface-raised px-2 py-0.5 text-xs font-medium text-secondary">
            {t('threads.list.following')}
          </span>
        ) : null}
      </button>
    </li>
  );
}

function ListSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-3 p-3">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center gap-3">
          <Skeleton className="size-4 shrink-0 rounded" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-3 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The channel's threads button, in its header (docs/02, threads): the active ones and, in
 * another tab, the inactive ones (7 days without messages), by pages. From here a standalone
 * thread is opened too.
 */
export function ThreadsButton({
  guildId,
  channel,
  canCreate,
}: {
  readonly guildId: string;
  readonly channel: Pick<ServerChannel, 'id' | 'name'>;
  readonly canCreate: boolean;
}) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'active' | 'inactive'>('active');
  const [creating, setCreating] = useState(false);
  const active = useActiveThreads(channel.id, open && tab === 'active');
  const inactive = useInactiveThreads(channel.id, open && tab === 'inactive');
  const openThread = useOpenThread((state) => state.openThread);

  const onOpen = (thread: Thread): void => {
    setOpen(false);
    openThread(guildId, thread.id);
  };

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <IconButton
            label={t('threads.list.title')}
            active={open}
            {...(open ? { tooltip: false as const } : {})}
          >
            <MessagesSquare aria-hidden="true" />
          </IconButton>
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="end"
          className="flex max-h-[min(70vh,600px)] w-[min(400px,calc(100vw-16px))] flex-col"
        >
          <Tabs
            value={tab}
            onValueChange={(value) => {
              setTab(value === 'inactive' ? 'inactive' : 'active');
            }}
            className="flex min-h-0 flex-1 flex-col"
          >
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
              <MessagesSquare aria-hidden="true" className="size-4 text-muted" />
              <h2 className="text-base font-semibold">{t('threads.list.title')}</h2>
              <TabsList className="ml-2">
                <TabsTrigger value="active">{t('threads.list.active')}</TabsTrigger>
                <TabsTrigger value="inactive">{t('threads.list.inactive')}</TabsTrigger>
              </TabsList>
              {canCreate ? (
                <Button
                  size="sm"
                  variant="secondary"
                  className="ml-auto h-8"
                  onClick={() => {
                    setOpen(false);
                    setCreating(true);
                  }}
                >
                  <Plus aria-hidden="true" />
                  {t('threads.list.new')}
                </Button>
              ) : null}
            </header>
            <TabsContent value="active" className="min-h-0 flex-1 overflow-y-auto p-2">
              {active.isPending ? (
                <ListSkeleton />
              ) : active.isError ? (
                <p role="alert" className="p-3 text-sm text-danger-text">
                  {t('threads.list.loadError')}
                </p>
              ) : active.data.length === 0 ? (
                <EmptyList text={t('threads.list.emptyActive')} />
              ) : (
                <ul aria-label={t('threads.list.active')} className="flex flex-col">
                  {active.data.map((thread) => (
                    <ThreadListRow key={thread.id} thread={thread} onOpen={onOpen} />
                  ))}
                </ul>
              )}
            </TabsContent>
            <TabsContent value="inactive" className="min-h-0 flex-1 overflow-y-auto p-2">
              {inactive.isPending ? (
                <ListSkeleton />
              ) : inactive.isError ? (
                <p role="alert" className="p-3 text-sm text-danger-text">
                  {t('threads.list.loadError')}
                </p>
              ) : inactive.data.pages[0]?.threads.length === 0 ? (
                <EmptyList text={t('threads.list.emptyInactive')} />
              ) : (
                <>
                  <ul aria-label={t('threads.list.inactive')} className="flex flex-col">
                    {inactive.data.pages
                      .flatMap((page) => page.threads)
                      .map((thread) => (
                        <ThreadListRow key={thread.id} thread={thread} onOpen={onOpen} />
                      ))}
                  </ul>
                  {inactive.hasNextPage ? (
                    <div className="flex justify-center p-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={inactive.isFetchingNextPage}
                        onClick={() => {
                          void inactive.fetchNextPage();
                        }}
                      >
                        {t('threads.list.more')}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </TabsContent>
          </Tabs>
        </PopoverContent>
      </Popover>
      {creating ? (
        <CreateThreadDialog
          guildId={guildId}
          channel={channel}
          message={null}
          onOpenChange={setCreating}
        />
      ) : null}
    </>
  );
}

function EmptyList({ text }: { readonly text: string }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
        <MessagesSquare aria-hidden="true" className="size-5" />
      </span>
      <p className="max-w-72 text-base text-secondary text-balance">{text}</p>
    </div>
  );
}

/**
 * The active threads you follow under their channel in the list (docs/02, threads), each with
 * its unreads and mentions, and an elbow that hangs it from the channel. Only the ids are
 * subscribed: a message in one repaints its own row.
 */
export function FollowedThreads({
  server,
  parentId,
  activeThreadId,
}: {
  readonly server: Server;
  readonly parentId: string;
  readonly activeThreadId: string | null;
}) {
  const ids = useGatewayStore(useShallow((state) => followedThreadIdsOf(state, parentId)));
  if (ids.length === 0) return null;
  // A gap above them: an open thread and its channel are both marked, and stuck together they
  // read as a single block. The first elbow reaches up through it, so it still hangs.
  return (
    <ul className="flex flex-col pt-1">
      {ids.map((id, index) => (
        <FollowedThreadRow
          key={id}
          server={server}
          parentId={parentId}
          threadId={id}
          active={activeThreadId === id}
          first={index === 0}
        />
      ))}
    </ul>
  );
}

const FollowedThreadRow = memo(function FollowedThreadRow({
  server,
  parentId,
  threadId,
  active,
  first,
}: {
  readonly server: Server;
  readonly parentId: string;
  readonly threadId: string;
  readonly active: boolean;
  /** The first under its channel: its elbow crosses the gap above the list. */
  readonly first: boolean;
}) {
  const { t } = useTranslation('chat');
  const thread = useThread(threadId);
  // With its channel's mute (docs/02, threads: a thread isn't muted on its own), and that one's
  // category's (Klang 0.0.24).
  const muted = useChannelMuted(
    parentId,
    server.channels.find((channel) => channel.id === parentId)?.parentId,
  );
  const unread = useChannelUnread(threadId) && !muted;
  const mentions = useChannelMentions(threadId);
  const openThread = useOpenThread((state) => state.openThread);
  if (!thread || !isThreadActive(thread.lastMessageId)) return null;
  return (
    <li className="relative">
      {/* The elbow that hangs it from its channel. */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute left-[15px] w-2.5 rounded-bl-[6px] border-b-2 border-l-2 border-line-strong/50',
          first ? '-top-1 h-[22px]' : 'top-0 h-[18px]',
        )}
      />
      {unread && !active ? (
        <span
          aria-hidden="true"
          className="absolute -left-2 top-1/2 h-2 w-1 -translate-y-1/2 rounded-r-full bg-primary"
        />
      ) : null}
      <Link
        to="/servers/$guildId/$channelId"
        params={{ guildId: server.id, channelId: parentId }}
        draggable={false}
        aria-current={active ? 'page' : undefined}
        aria-label={t('threads.sidebar.label', { name: thread.name })}
        data-followed-thread={threadId}
        onClick={() => {
          openThread(server.id, threadId);
        }}
        className={cn(
          'ml-7 flex h-8 items-center gap-2 rounded-ui pl-2 pr-1 outline-none transition-[background-color,color] duration-150 ease-out',
          'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover',
          active
            ? 'bg-surface-selected text-primary'
            : unread
              ? 'text-primary hover:bg-surface-raised'
              : 'text-muted hover:bg-surface-raised hover:text-secondary',
        )}
      >
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-sm',
            unread || active ? 'font-semibold' : 'font-medium',
            muted && !active && 'opacity-60',
          )}
        >
          {thread.name}
        </span>
        {unread && !active ? <span className="sr-only">{t('threads.sidebar.unread')}</span> : null}
        {mentions > 0 ? (
          <CountBadge
            count={mentions}
            aria-label={t('threads.sidebar.mentions', { count: mentions })}
          />
        ) : null}
      </Link>
    </li>
  );
});

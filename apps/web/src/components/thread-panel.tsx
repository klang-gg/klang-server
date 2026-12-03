/**
 * A thread's panel (Klang 0.0.24, docs/02 and docs/08, threads): next to its channel on
 * desktop, over the whole screen on a phone. The message it was born from goes on top (read from
 * its channel: it isn't copied) and the conversation below, the same `Conversation` as any
 * channel's, virtualized, with the thread's id: messages, unreads, reactions and pins work as in
 * a channel. Following, and with permission renaming, locking and deleting, from its header.
 */
import { Permission, canRenameThread, threadPermissions, type Message } from '@klang/shared';
import {
  Button,
  Dialog,
  DialogContent,
  IconButton,
  Input,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  showToast,
} from '@klang/ui';
import { ArrowLeft, X } from '@klang/ui/icons';
import { useQuery } from '@tanstack/react-query';
import {
  Hash,
  IdCard,
  Lock,
  LockOpen,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Trash2,
} from 'lucide-react';
import { useId, useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { selectUser, useGatewayStore } from '../lib/gateway-store.js';
import { copyWithNotice, copyableId } from '../lib/menu-actions.js';
import { messagesKey, type MessagePages } from '../lib/messages.js';
import { queryClient } from '../lib/query-client.js';
import { can } from '../lib/servers.js';
import { deleteThread, setFollowingThread, updateThread } from '../lib/thread-actions.js';

import { useChannelContext } from './channel-context.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { Conversation } from './conversation.js';
import { MessageListItem } from './message-list-item.js';
import { ProfileDialog } from './profile-dialog.js';
import { useFollowingThread, useThread } from './threads.js';

/**
 * The message a thread was born from (same id), from its channel's history if it's loaded, or
 * asked for once (`around`, one message). `null`: there's none (a standalone thread).
 */
function useStarterMessage(parentId: string, threadId: string) {
  return useQuery({
    queryKey: ['channels', parentId, 'starter', threadId],
    queryFn: async (): Promise<Message | null> => {
      const loaded = queryClient
        .getQueryData<MessagePages>(messagesKey(parentId))
        ?.pages.flat()
        .find((message) => message.id === threadId);
      if (loaded) return loaded;
      const page = await api.get<Message[]>(
        `/api/v1/channels/${parentId}/messages?around=${threadId}&limit=1`,
      );
      return page.find((message) => message.id === threadId) ?? null;
    },
    staleTime: Infinity,
  });
}

export function ThreadPanel({
  guildId,
  threadId,
  onClose,
}: {
  readonly guildId: string;
  readonly threadId: string;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const thread = useThread(threadId);
  const parentId = thread?.parentId ?? '';
  const context = useChannelContext(
    guildId,
    parentId,
    thread === undefined ? undefined : { locked: thread.locked },
  );
  const { server, channel, mentions, authorColor, permissions } = context;
  const me = useGatewayStore(selectUser);
  const following = useFollowingThread(threadId);
  const starter = useStarterMessage(parentId, threadId);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!server || !channel || !thread) return null;

  const parentPermissions = BigInt(channel.permissions);
  const inThread = threadPermissions(parentPermissions, thread).toString();
  const manages = can(channel.permissions, Permission.MANAGE_THREADS);
  const renames = canRenameThread(BigInt(inThread), thread, me?.id ?? '');

  const run = (work: Promise<unknown>, done: string): void => {
    setBusy(true);
    work
      .then(() => {
        showToast(done);
      })
      .catch((error: unknown) => {
        showToast(error instanceof Error ? error.message : t('threads.panel.failed'), {
          kind: 'error',
        });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const header = (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line pl-3 pr-1.5 max-md:pl-1">
      <IconButton label={t('threads.panel.back')} className="md:hidden" onClick={onClose}>
        <ArrowLeft aria-hidden="true" />
      </IconButton>
      <MessagesSquare
        aria-hidden="true"
        className="size-[18px] shrink-0 text-muted max-md:hidden"
      />
      <div className="min-w-0 flex-1">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <span className="truncate">{thread.name}</span>
          {thread.locked ? (
            <Lock aria-label={t('threads.locked')} className="size-3.5 shrink-0 text-muted" />
          ) : null}
        </h2>
        <p className="flex items-center gap-0.5 truncate text-xs text-muted">
          <Hash aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">{channel.name}</span>
        </p>
      </div>
      <Button
        size="sm"
        variant={following ? 'ghost' : 'secondary'}
        className="h-8 shrink-0"
        aria-pressed={following}
        onClick={() => {
          setFollowingThread(thread, !following).catch((error: unknown) => {
            showToast(error instanceof Error ? error.message : t('threads.panel.failed'), {
              kind: 'error',
            });
          });
        }}
      >
        {following ? t('threads.panel.unfollow') : t('threads.panel.follow')}
      </Button>
      {/* For everyone: at least its id, which a webhook needs to post here (`?thread_id=`). */}
      <Menu>
        <MenuTrigger asChild>
          <IconButton label={t('threads.panel.more')} tooltip={false} disabled={busy}>
            <MoreHorizontal aria-hidden="true" />
          </IconButton>
        </MenuTrigger>
        <MenuContent align="end">
          {renames ? (
            <MenuItem
              onSelect={() => {
                setRenaming(true);
              }}
            >
              <Pencil aria-hidden="true" />
              {t('threads.panel.rename')}
            </MenuItem>
          ) : null}
          {manages ? (
            <MenuItem
              onSelect={() => {
                run(
                  updateThread(thread.id, { locked: !thread.locked }),
                  thread.locked ? t('threads.panel.unlocked') : t('threads.panel.lockedDone'),
                );
              }}
            >
              {thread.locked ? <LockOpen aria-hidden="true" /> : <Lock aria-hidden="true" />}
              {thread.locked ? t('threads.panel.unlock') : t('threads.panel.lock')}
            </MenuItem>
          ) : null}
          {manages ? (
            <>
              <MenuSeparator />
              <MenuItem
                danger
                onSelect={() => {
                  setDeleting(true);
                }}
              >
                <Trash2 aria-hidden="true" />
                {t('threads.panel.delete')}
              </MenuItem>
            </>
          ) : null}
          {renames || manages ? <MenuSeparator /> : null}
          <MenuItem
            onSelect={() => {
              copyWithNotice(copyableId(thread.id), t('common:notices.idCopied'));
            }}
          >
            <IdCard aria-hidden="true" />
            {t('threads.panel.copyId')}
          </MenuItem>
        </MenuContent>
      </Menu>
      <IconButton
        label={t('threads.panel.close')}
        tooltip={false}
        className="max-md:hidden"
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </IconButton>
    </header>
  );

  const beginning = (
    <div className="flex flex-col gap-3 px-4 pb-2 pt-6">
      <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
        <MessagesSquare aria-hidden="true" className="size-5" />
      </span>
      <h3 className="text-xl font-semibold text-primary text-balance">{thread.name}</h3>
      {starter.data === undefined ? null : starter.data === null ? (
        <p className="text-base text-secondary">{t('threads.panel.beginning')}</p>
      ) : starter.data.deletedAt !== null ? (
        <p className="flex items-center gap-1.5 text-base italic text-muted">
          <Trash2 aria-hidden="true" className="size-3.5" />
          {t('threads.panel.originalDeleted')}
        </p>
      ) : (
        <div
          data-thread-starter
          className="rounded-card border-l-2 border-line-strong/60 bg-surface-raised/50 py-2 pl-3 pr-2"
        >
          <MessageListItem
            message={starter.data}
            mentions={mentions}
            authorColor={starter.data.author ? authorColor(starter.data.author.id) : null}
          />
        </div>
      )}
    </div>
  );

  return (
    <aside
      aria-label={t('threads.panel.label', { name: thread.name })}
      data-thread-panel={thread.id}
      className="flex min-h-0 w-[min(440px,42vw)] shrink-0 animate-[fade-in_150ms_var(--ease-out)] flex-col border-l border-line bg-surface-base text-primary max-md:fixed max-md:inset-0 max-md:z-40 max-md:w-full max-md:border-l-0"
    >
      <div className="flex min-h-0 flex-1">
        <Conversation
          key={thread.id}
          channelId={thread.id}
          title={thread.name}
          placeholder={t('threads.panel.placeholder', { name: thread.name })}
          header={header}
          panel={null}
          beginning={beginning}
          permissions={permissions}
          mentions={mentions}
          nameOf={context.nameOf}
          colorOf={authorColor}
          onViewProfile={context.onViewProfile}
          onUserMenu={context.onUserMenu}
          searchCandidates={context.searchCandidates}
          searchChannels={context.searchChannels}
          scope="server"
          commandsIn={guildId}
        />
      </div>

      {renaming ? (
        <RenameThreadDialog
          name={thread.name}
          onOpenChange={setRenaming}
          onSave={(name) => {
            setRenaming(false);
            run(updateThread(thread.id, { name }), t('threads.panel.renamed'));
          }}
        />
      ) : null}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('threads.panel.deleteTitle', { name: thread.name })}
        action={t('threads.panel.delete')}
        dangerous
        pending={busy}
        onConfirm={() => {
          setDeleting(false);
          run(deleteThread(thread.id), t('threads.panel.deleted'));
        }}
      >
        <p className="text-base text-secondary">{t('threads.panel.deleteText')}</p>
      </ConfirmDialog>
      {context.userMenu}
      {/* The full profile, from a person's card or menu in the thread: as in the channel and
          in the voice channel's chat, whoever uses the context draws it. */}
      <ProfileDialog
        user={context.profile}
        server={server}
        onClose={() => {
          context.setProfile(null);
        }}
      />
    </aside>
  );
}

function RenameThreadDialog({
  name,
  onOpenChange,
  onSave,
}: {
  readonly name: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (name: string) => void;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const id = useId();
  const [value, setValue] = useState(name);
  const trimmed = value.trim();
  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    if (trimmed === '' || trimmed === name) return;
    onSave(trimmed);
  };
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        title={t('threads.panel.rename')}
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
            <Button type="submit" form={`${id}-form`} disabled={trimmed === '' || trimmed === name}>
              {t('common:actions.save')}
            </Button>
          </>
        }
      >
        <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-name`} className="text-sm font-medium text-secondary">
            {t('threads.dialog.name')}
          </label>
          <Input
            id={`${id}-name`}
            value={value}
            maxLength={100}
            autoFocus
            onChange={(event) => {
              setValue(event.target.value);
            }}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}

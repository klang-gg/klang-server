/**
 * Pinned messages (docs/00): the header's pin with its list, the confirmation for pinning or
 * unpinning and the notice left in the conversation.
 */
import type { Message } from '@klang/shared';
import {
  Button,
  IconButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  Tooltip,
} from '@klang/ui';
import { X } from '@klang/ui/icons';
import { Pin } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import { usePins, usePinMessage } from '../lib/pins.js';
import type { OpenProfile } from '../lib/profile-card.js';

import { ConfirmDialog } from './confirm-dialog.js';
import type { MentionContext } from './conversation.js';
import { MessageListItem } from './message-list-item.js';

/**
 * Where it's pinned: it changes how the place is named ("this channel", "this group"…). Each
 * sentence that names it is one key per place (`search:pinned.*.<scope>`), whole.
 */
export type PinScope = 'dm' | 'group' | 'server';

/**
 * The header's pin and its list. It can also be opened from outside: the conversation's
 * "pinned a message" notice has its "See all".
 */
export function PinnedMessagesButton({
  channelId,
  scope,
  open,
  onOpenChange,
  canPin,
  mentions,
  colorOf,
  onJump,
  onUnpin,
}: {
  readonly channelId: string;
  readonly scope: PinScope;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly canPin: boolean;
  readonly mentions: MentionContext;
  readonly colorOf: (userId: string) => number | null;
  /** Takes you to the message in the conversation (and closes the list). */
  readonly onJump: (message: Message) => void;
  readonly onUnpin: (message: Message, skipConfirm: boolean) => void;
}) {
  const { t } = useTranslation('search');
  const pinned = usePins(channelId, open);

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <IconButton
          label={t('pinned.title')}
          active={open}
          {...(open ? { tooltip: false as const } : {})}
        >
          <Pin aria-hidden="true" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        className="flex max-h-[min(70vh,640px)] w-[min(420px,calc(100vw-16px))] flex-col"
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2">
          <Pin aria-hidden="true" className="size-4 text-muted" />
          <h2 className="text-base font-semibold">{t('pinned.title')}</h2>
          {pinned.data && pinned.data.length > 0 ? (
            <span data-tabular className="text-sm text-muted">
              {pinned.data.length}
            </span>
          ) : null}
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {pinned.isPending ? (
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
          ) : pinned.isError ? (
            <p role="alert" className="p-3 text-sm text-danger-text">
              {t('pinned.loadError')}
            </p>
          ) : pinned.data.length === 0 ? (
            <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
              <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
                <Pin aria-hidden="true" className="size-5" />
              </span>
              <p className="max-w-72 text-base text-primary text-balance">
                {t(`pinned.empty.${scope}`)}
              </p>
              <p className="max-w-72 text-sm text-muted text-pretty">
                <SafeTrans
                  t={t}
                  i18nKey="pinned.listTip"
                  components={{ strong: <span className="font-medium text-secondary" /> }}
                />
              </p>
            </div>
          ) : (
            <ul aria-label={t('pinned.title')} className="flex flex-col gap-1">
              {pinned.data.map((message) => (
                <li
                  key={message.id}
                  data-animates-images
                  className="reveal relative rounded-card p-3 transition-colors duration-150 ease-out focus-within:bg-surface-hover hover:bg-surface-hover"
                >
                  <MessageListItem
                    message={message}
                    mentions={mentions}
                    authorColor={message.author ? colorOf(message.author.id) : null}
                  />
                  <div className="revealable absolute right-2 top-2 flex items-center gap-0.5 rounded-ui bg-surface-overlay p-0.5 shadow-overlay">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2.5"
                      onClick={() => {
                        onJump(message);
                      }}
                    >
                      {t('pinned.jump')}
                    </Button>
                    {canPin ? (
                      <IconButton
                        label={t('pinned.unpin')}
                        size="xs"
                        className="rounded-[6px]"
                        onClick={(event) => {
                          onUnpin(message, event.shiftKey);
                        }}
                      >
                        <X aria-hidden="true" />
                      </IconButton>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Pinning or unpinning, with the message in view: it's what's going to stay at the top for
 * everyone. With Shift held it doesn't ask (it's said here, since a shortcut nobody sees
 * doesn't exist). If the API says no —the cap of 50—, the reason shows in the dialog itself.
 */
export function ConfirmPinDialog({
  message,
  pin,
  scope,
  pending,
  error,
  mentions,
  colorOf,
  onClose,
  onConfirm,
}: {
  readonly message: Message | null;
  readonly pin: boolean;
  readonly scope: PinScope;
  readonly pending: boolean;
  readonly error: string | null;
  readonly mentions: MentionContext;
  readonly colorOf: (userId: string) => number | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const { t } = useTranslation('search');
  return (
    <ConfirmDialog
      open={message !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={pin ? t('pinned.confirm.pinTitle') : t('pinned.confirm.unpinTitle')}
      action={pin ? t('pinned.confirm.pin') : t('pinned.confirm.unpin')}
      dangerous={!pin}
      pending={pending}
      error={error}
      onConfirm={onConfirm}
    >
      <p>{pin ? t(`pinned.confirm.pinText.${scope}`) : t(`pinned.confirm.unpinText.${scope}`)}</p>
      {message ? (
        <div className="max-h-56 overflow-hidden rounded-card bg-surface-raised p-3 shadow-raised">
          <MessageListItem
            message={message}
            mentions={mentions}
            authorColor={message.author ? colorOf(message.author.id) : null}
          />
        </div>
      ) : null}
      <p className="text-sm text-muted">
        <SafeTrans
          t={t}
          i18nKey="pinned.confirm.tip"
          components={{
            strong: <span className="font-medium text-secondary" />,
            key: <kbd className="font-sans font-medium text-secondary" />,
          }}
        />
      </p>
    </ConfirmDialog>
  );
}

/**
 * The notice left in the conversation: "Ana pinned a message to this channel". "A message"
 * takes you to it, and "See all" opens the pin's list.
 */
export function PinNoticeRow({
  message,
  isMine,
  time,
  scope,
  onViewProfile,
  onJumpToMessage,
  onShowPinned,
  actions,
  nickname = null,
}: {
  readonly message: Message;
  /** Their nickname in this server, if they have one (docs/02, nicknames): it wins over their name. */
  readonly nickname?: string | null;
  readonly isMine: boolean;
  readonly time: string;
  readonly scope: PinScope;
  readonly onViewProfile: OpenProfile;
  readonly onJumpToMessage: (messageId: string) => void;
  readonly onShowPinned: (() => void) | null;
  /** Deleting the notice, for whoever can: mounted on hover, like in a message. */
  readonly actions?: ReactNode;
}) {
  const { t } = useTranslation('search');
  const f = useFormatter();
  const author = message.author;
  // A deleted notice leaves no tombstone: there's nothing to read in it.
  if (message.deletedAt !== null) return null;
  const link =
    'font-medium text-primary underline-offset-2 outline-none hover:underline focus-visible:underline';
  // The sentence's pieces: "a message" takes you to it (if it's known which), and the name, to
  // the profile. The keys are the placeholders of the i18n strings.
  const parts = {
    message:
      message.replyToId === null ? (
        <span />
      ) : (
        <button
          type="button"
          className={link}
          onClick={() => {
            if (message.replyToId !== null) onJumpToMessage(message.replyToId);
          }}
        />
      ),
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
  };

  return (
    <div className="reveal relative flex items-center gap-3 py-1 pl-[18px] pr-4">
      <span
        aria-hidden="true"
        className="flex size-6 shrink-0 items-center justify-center text-muted"
      >
        <Pin className="size-4" />
      </span>
      <p className="min-w-0 text-base text-secondary">
        {isMine ? (
          <SafeTrans t={t} i18nKey={`pinned.notice.yours.${scope}`} components={parts} />
        ) : (
          <SafeTrans
            t={t}
            i18nKey={`pinned.notice.fromOther.${scope}`}
            values={{
              name: author ? (nickname ?? author.displayName) : t('pinned.notice.someone'),
            }}
            components={parts}
          />
        )}
        {onShowPinned ? (
          <>
            {' '}
            <button type="button" className={link} onClick={onShowPinned}>
              {t('pinned.notice.seeAll')}
            </button>
          </>
        ) : null}{' '}
        <Tooltip
          label={f.date(message.createdAt, {
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
          })}
          side="top"
        >
          <time dateTime={message.createdAt} data-tabular className="text-xs text-muted">
            {time}
          </time>
        </Tooltip>
      </p>
      {/*
        Out of the flow: the button (invisible until hover) measured 28 px and made the row
        taller than its text, with the gap below.
      */}
      {actions ? (
        <span className="absolute inset-y-0 right-4 flex items-center">{actions}</span>
      ) : null}
    </div>
  );
}

/**
 * Pinning or unpinning with its confirmation, for the conversation and for the pin's list
 * (which lives in the header): `request` is stable, so it can be passed to the memoised rows
 * without remaking them, and `dialog` is rendered wherever it's used.
 */
export function usePinConfirmation({
  channelId,
  scope,
  mentions,
  colorOf,
}: {
  readonly channelId: string;
  readonly scope: PinScope;
  readonly mentions: MentionContext;
  readonly colorOf: (userId: string) => number | null;
}): {
  readonly request: (message: Message, skipConfirm: boolean) => void;
  readonly dialog: ReactNode;
} {
  const { t } = useTranslation('search');
  const pinMutation = usePinMessage(channelId);
  const [requested, setRequested] = useState<{ message: Message; pin: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mutate = pinMutation.mutate;
  const apply = useCallback(
    (message: Message, pin: boolean) => {
      mutate(
        { messageId: message.id, pin },
        {
          onSuccess: () => {
            setRequested(null);
          },
          // If it fails without having asked (with Shift), the reason shows in the dialog.
          onError: (reason) => {
            setRequested({ message, pin });
            setError(
              reason instanceof ApiRequestError ? reason.message : t('pinned.error.offline'),
            );
          },
        },
      );
    },
    [mutate, t],
  );

  const applyRef = useRef(apply);
  useLayoutEffect(() => {
    applyRef.current = apply;
  });
  const request = useCallback((message: Message, skipConfirm: boolean) => {
    const pin = message.pinnedAt === null;
    setError(null);
    if (skipConfirm) applyRef.current(message, pin);
    else setRequested({ message, pin });
  }, []);

  // Memoised: whoever renders it (the conversation) repaints on every scroll frame, and the
  // dialog, closed, has no reason to be remade with it.
  const pending = pinMutation.isPending;
  const dialog = useMemo(
    () => (
      <ConfirmPinDialog
        message={requested?.message ?? null}
        pin={requested?.pin ?? true}
        scope={scope}
        pending={pending}
        error={error}
        mentions={mentions}
        colorOf={colorOf}
        onClose={() => {
          setRequested(null);
        }}
        onConfirm={() => {
          if (requested) apply(requested.message, requested.pin);
        }}
      />
    ),
    [requested, scope, pending, error, mentions, colorOf, apply],
  );

  return { request, dialog };
}

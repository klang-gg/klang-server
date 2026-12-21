/**
 * Message requests (Klang 0.0.28, R2; docs/08, "Solicitudes de mensaje"): the row in the direct
 * messages list, the Requests screen, and the bar of a conversation that is still a request.
 *
 * A request waits without calling: no rail, no counters, no sound and no notification. The only
 * number is the one in its own row (the requests are something that waits for you, like the
 * friend requests: the red counter, docs/08). The person who wrote doesn't know it's here.
 */
import {
  useGatewayStore,
  useMessageRequests,
  useConversationUnread,
  type PrivateChannel,
} from '@klang/client/gateway-store';
import { Avatar, Button, CountBadge, IconButton, cn } from '@klang/ui';
import { Ban, Check, MessageCircle, X } from '@klang/ui/icons';
import { Link, useMatchRoute, useNavigate } from '@tanstack/react-router';
import { memo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { usePrivateChannel } from '../lib/conversations.js';
import { useAcceptRequest, useBlockRequest, useIgnoreRequest } from '../lib/message-requests.js';

import { EmptyState, Pane } from './pane.js';

/** The row's look, the same as "Friends" next to it (conversation-list.tsx). */
const ROW =
  'flex h-11 items-center gap-3 rounded-ui px-2 outline-none transition-[background-color,color] duration-150 ease-out ' +
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover';
const ROW_ACTIVE = 'bg-surface-selected text-primary';
const ROW_IDLE = 'text-secondary hover:bg-surface-raised hover:text-primary';

/**
 * "Message requests" in the direct messages list, below "Friends": only when there's one to see,
 * with how many (the only place they're counted).
 */
export function MessageRequestsRow() {
  const { t } = useTranslation('people');
  const requests = useMessageRequests();
  const matchRoute = useMatchRoute();
  const active = Boolean(matchRoute({ to: '/messages/requests' }));
  if (requests.length === 0 && !active) return null;

  return (
    <Link
      to="/messages/requests"
      aria-current={active ? 'page' : undefined}
      className={`${ROW} ${active ? ROW_ACTIVE : ROW_IDLE}`}
    >
      <span className="flex size-8 items-center justify-center">
        <MessageCircle aria-hidden="true" className="size-[18px]" />
      </span>
      <span className="flex-1 truncate text-base font-medium">{t('messageRequests.title')}</span>
      {requests.length > 0 ? <CountBadge count={requests.length} /> : null}
    </Link>
  );
}

/** A round action on a request's row, lit when hovering the row (as on the friends page). */
function RowAction({
  label,
  onClick,
  disabled,
  tone,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled: boolean;
  readonly tone: 'accept' | 'neutral' | 'reject';
  readonly children: ReactNode;
}) {
  return (
    <IconButton
      label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'rounded-full bg-surface-raised shadow-raised group-hover/request:bg-surface-hover',
        tone === 'accept' && 'hover:text-success',
        tone === 'reject' && 'hover:text-danger-text',
      )}
    >
      {children}
    </IconButton>
  );
}

/** One request: who, and the three answers. The row opens the conversation to read it. */
const RequestRow = memo(function RequestRow({ channelId }: { readonly channelId: string }) {
  const { t } = useTranslation('people');
  const channel = usePrivateChannel(channelId);
  const unread = useConversationUnread(channelId);
  const accept = useAcceptRequest();
  const ignore = useIgnoreRequest();
  const block = useBlockRequest();
  const other = channel?.recipients[0];
  if (!channel || !other) return null;
  const busy = accept.isPending || ignore.isPending || block.isPending;

  return (
    <li className="group/request" data-request={channelId}>
      <div className="-mx-3 flex h-16 items-center gap-3 rounded-card px-3 transition-colors duration-150 ease-out hover:bg-surface-raised">
        <Link
          to="/messages/$channelId"
          params={{ channelId }}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-ui outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          <Avatar
            name={other.displayName}
            src={other.avatarUrl}
            accentColor={other.accentColor}
            size="lg"
          />
          <span className="min-w-0 flex-1 leading-tight">
            <span
              className={cn(
                'block truncate text-base',
                unread ? 'font-semibold text-primary' : 'font-medium text-primary',
              )}
            >
              {other.displayName}
            </span>
            <span className="block truncate text-sm text-muted">{other.username}</span>
          </span>
        </Link>
        <div className="flex shrink-0 items-center gap-2">
          <RowAction
            label={t('messageRequests.acceptUser', { name: other.displayName })}
            tone="accept"
            disabled={busy}
            onClick={() => {
              accept.mutate(channelId);
            }}
          >
            <Check aria-hidden="true" />
          </RowAction>
          <RowAction
            label={t('messageRequests.ignoreUser', { name: other.displayName })}
            tone="neutral"
            disabled={busy}
            onClick={() => {
              ignore.mutate(channelId);
            }}
          >
            <X aria-hidden="true" />
          </RowAction>
          <RowAction
            label={t('messageRequests.blockUser', { name: other.displayName })}
            tone="reject"
            disabled={busy}
            onClick={() => {
              block.mutate({ channelId, userId: other.id, name: other.displayName });
            }}
          >
            <Ban aria-hidden="true" />
          </RowAction>
        </div>
      </div>
    </li>
  );
});

/** Whether READY has filled the store once (a reconnection keeps what it had). */
const selectLoaded = (state: { readonly user: unknown }): boolean => state.user !== null;

/**
 * The Requests screen (`/messages/requests`). Opened before READY (a reload on it), its list
 * isn't known yet: nothing under the title until it is, rather than "No message requests" for an
 * instant and then the list.
 */
export function MessageRequests() {
  const { t } = useTranslation('people');
  const requests = useMessageRequests();
  const loaded = useGatewayStore(selectLoaded);

  return (
    <Pane title={t('messageRequests.title')} icon={MessageCircle}>
      {!loaded ? null : requests.length === 0 ? (
        <EmptyState title={t('messageRequests.emptyTitle')} icon={MessageCircle}>
          <p className="max-w-sm text-base text-secondary">{t('messageRequests.emptyText')}</p>
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-4">
          <p className="max-w-xl text-sm text-secondary">{t('messageRequests.explanation')}</p>
          <section>
            <h2 className="pb-2 text-xs font-medium text-muted">
              {t('messageRequests.waiting')} <span data-tabular>— {requests.length}</span>
            </h2>
            <ul className="flex flex-col gap-0.5">
              {requests.map((channelId) => (
                <RequestRow key={channelId} channelId={channelId} />
              ))}
            </ul>
          </section>
        </div>
      )}
    </Pane>
  );
}

/**
 * Above a conversation that is still one of your requests: who it is and the three answers.
 * Replying also accepts it (the API does it with your message), so the composer stays.
 */
export function MessageRequestBar({ channel }: { readonly channel: PrivateChannel }) {
  const { t } = useTranslation('people');
  const navigate = useNavigate();
  const accept = useAcceptRequest();
  const ignore = useIgnoreRequest();
  const block = useBlockRequest();
  const other = channel.recipients[0];
  if (!other) return null;
  const busy = accept.isPending || ignore.isPending || block.isPending;
  const back = (): void => {
    void navigate({ to: '/messages/requests' });
  };

  return (
    <div
      role="region"
      aria-label={t('messageRequests.barLabel')}
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-3"
    >
      <p className="min-w-0 flex-1 basis-64 text-sm text-secondary">
        {t('messageRequests.bar', { name: other.displayName })}
      </p>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            accept.mutate(channel.channelId);
          }}
        >
          <Check aria-hidden="true" />
          {t('messageRequests.accept')}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => {
            // To Requests first: this conversation leaves (and its screen with it).
            back();
            ignore.mutate(channel.channelId);
          }}
        >
          {t('messageRequests.ignore')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            back();
            block.mutate({
              channelId: channel.channelId,
              userId: other.id,
              name: other.displayName,
            });
          }}
        >
          <Ban aria-hidden="true" />
          {t('messageRequests.block')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Leaving a private conversation, always with confirmation (docs/08, destructive actions ask
 * first): leaving a group or closing a DM (docs/02, closing a DM).
 *
 * A single dialog for every place it's done from —the group header's "⋯", the right click
 * in the list and in the rail, and the row's X—, so they all say the same thing. The
 * conversation leaves the list when the API answers (`useRemoveRecipient`,
 * `useCloseConversation`) and, if it was open, the view goes back to Friends by itself.
 */
import { selectUser, useGatewayStore } from '@klang/client/gateway-store';
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import {
  conversationName,
  useCloseConversation,
  usePrivateChannel,
  useRemoveRecipient,
} from '../lib/conversations.js';

import { ConfirmDialog } from './confirm-dialog.js';

interface LeaveOrClose {
  readonly request: (channelId: string) => void;
  readonly dialog: ReactNode;
}

export function useLeaveOrClose(): LeaveOrClose {
  const { t } = useTranslation('chat');
  const [channelId, setChannelId] = useState<string | null>(null);
  const channel = usePrivateChannel(channelId);
  const me = useGatewayStore(selectUser);
  const leave = useRemoveRecipient(channelId ?? '');
  const close = useCloseConversation();

  // Always the same function: the list row doesn't repaint because of it (`memo`).
  const request = useCallback((id: string) => {
    setChannelId(id);
  }, []);
  const finish = (open: boolean): void => {
    if (open) return;
    setChannelId(null);
    // This time's failure doesn't stay around for the next conversation.
    leave.reset();
    close.reset();
  };

  if (!channel || !me) return { request, dialog: null };
  const name = conversationName(channel);

  if (channel.type === 'dm') {
    return {
      request,
      dialog: (
        <ConfirmDialog
          open
          onOpenChange={finish}
          title={t('private.close.title', { name })}
          action={t('private.closeDm')}
          dangerous={false}
          pending={close.isPending}
          error={close.isError ? errorText(close.error, t('private.close.error')) : null}
          onConfirm={() => {
            close.mutate(channel.channelId, {
              onSuccess: () => {
                setChannelId(null);
              },
            });
          }}
        >
          <p>{t('private.close.text')}</p>
        </ConfirmDialog>
      ),
    };
  }

  // If you're the owner, the group passes to whoever has been inside the longest: the first
  // of `recipients`, which arrive in join order (docs/03).
  const isOwner = channel.ownerId === me.id;
  const heir = isOwner ? channel.recipients[0] : undefined;

  return {
    request,
    dialog: (
      <ConfirmDialog
        open
        onOpenChange={finish}
        title={t('private.logOut.title', { name })}
        action={t('private.leaveGroup')}
        pending={leave.isPending}
        error={leave.isError ? errorText(leave.error, t('private.logOut.error')) : null}
        onConfirm={() => {
          leave.mutate(me.id, {
            onSuccess: () => {
              setChannelId(null);
            },
          });
        }}
      >
        <p>{t('private.logOut.text')}</p>
        {heir ? (
          <p>{t('private.logOut.passesTo', { name: heir.displayName })}</p>
        ) : channel.recipients.length === 0 ? (
          <p>{t('private.logOut.leftEmpty')}</p>
        ) : null}
      </ConfirmDialog>
    ),
  };
}

/** What the API says, already in its language, or the usual text. */
function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}

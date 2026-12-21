/**
 * Pinned messages on the client (docs/02, pins), shared by the web (the header's pin) and the
 * phone (the chat's pinned sheet, docs/19).
 *
 * A channel's list is requested when it opens and kept up to date with the events: a
 * `CHANNEL_PINS_UPDATE` changes the message in the conversation at once and asks for the list
 * again only if someone is looking at it (otherwise, it's requested when opened). No asking
 * every so often.
 */
import type { ChannelPinsUpdatePayload } from '@klang/protocol';
import type { Message } from '@klang/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { messagesKey, updateMessagePages, type MessagePages } from './messages.js';

export function pinsKey(channelId: string): readonly unknown[] {
  return ['channels', channelId, 'pins'];
}

/** A channel's pinned messages, from last to first. Requested the first time they're opened. */
export function usePins(channelId: string, enabled: boolean) {
  return useQuery({
    queryKey: pinsKey(channelId),
    queryFn: () => api.get<Message[]>(`/api/v1/channels/${channelId}/pins`),
    enabled,
    // What changes arrives through the gateway: when it does, the list is marked stale and
    // requested again if it's open (see `applyPinsUpdate`).
    staleTime: Infinity,
  });
}

/** Sets or removes a message's pin date in whatever of the channel is loaded. */
function markInConversation(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  pinnedAt: string | null,
): void {
  updateMessagePages(queryClient, channelId, (cache) =>
    cache === undefined
      ? cache
      : {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) => (message.id === messageId ? { ...message, pinnedAt } : message)),
          ),
        },
  );
}

/**
 * A `CHANNEL_PINS_UPDATE`: the message changes in the conversation at once, and the list is
 * rebuilt. On unpin it's removed without waiting; on pin it's requested again, because the
 * message may not be loaded and the list needs it whole.
 */
export function applyPinsUpdate(queryClient: QueryClient, update: ChannelPinsUpdatePayload): void {
  markInConversation(queryClient, update.channelId, update.messageId, update.pinnedAt);
  if (update.pinnedAt === null) removeFromPins(queryClient, update.channelId, update.messageId);
  void queryClient.invalidateQueries({ queryKey: pinsKey(update.channelId) });
}

/** Takes a message out of the pinned list (when unpinned or deleted). */
export function removeFromPins(queryClient: QueryClient, channelId: string, id: string): void {
  queryClient.setQueryData<Message[]>(pinsKey(channelId), (list) =>
    list?.filter((message) => message.id !== id),
  );
}

/** An edited message, also in the pinned list if it's in it. */
export function updateInPins(queryClient: QueryClient, message: Message): void {
  queryClient.setQueryData<Message[]>(pinsKey(message.channelId), (list) =>
    list?.map((pinned) =>
      pinned.id === message.id
        ? { ...message, reactions: pinned.reactions, pinnedAt: pinned.pinnedAt }
        : pinned,
    ),
  );
}

/**
 * Pins or unpins. The change is painted instantly, just as the others will see it when the
 * event reaches them; if the API says no (the cap of 50, for example), it's undone.
 */
export function usePinMessage(channelId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ messageId, pin }: { messageId: string; pin: boolean }) =>
      pin
        ? api.put(`/api/v1/channels/${channelId}/pins/${messageId}`)
        : api.delete(`/api/v1/channels/${channelId}/pins/${messageId}`),
    onMutate: ({ messageId, pin }) => {
      const previous =
        queryClient
          .getQueryData<MessagePages>(messagesKey(channelId))
          ?.pages.flat()
          .find((message) => message.id === messageId)?.pinnedAt ?? null;
      markInConversation(queryClient, channelId, messageId, pin ? new Date().toISOString() : null);
      if (!pin) removeFromPins(queryClient, channelId, messageId);
      return { previous };
    },
    onError: (_error, { messageId }, context) => {
      markInConversation(queryClient, channelId, messageId, context?.previous ?? null);
      void queryClient.invalidateQueries({ queryKey: pinsKey(channelId) });
    },
  });
}

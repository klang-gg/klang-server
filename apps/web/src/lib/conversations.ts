/**
 * Private conversations: DMs and groups.
 *
 * The list arrives in the `READY` and is kept alive with the gateway events, so there's no
 * periodic query. The client never polls.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { conversationById, useLiveConversation, useGatewayStore } from './gateway-store.js';
import type { PrivateChannel } from './gateway-store.js';

/** A group's name or, if it has none, those of the people inside. */
export function conversationName(channel: PrivateChannel): string {
  return channel.name ?? channel.recipients.map((user) => user.displayName).join(', ');
}

export function usePrivateChannels(): PrivateChannel[] {
  return useGatewayStore((state) => state.privateChannels);
}

/** A conversation, with the people inside as they are now (`useLiveConversation`). */
export function usePrivateChannel(channelId: string | null): PrivateChannel | null {
  return useLiveConversation(
    useGatewayStore((state) => conversationById(state.privateChannels, channelId)),
  );
}

/**
 * Opens the DM with someone, creating it if it's the first time you talk.
 *
 * The conversation enters the list with the response, without waiting for its
 * `CHANNEL_CREATE`: the caller navigates to it as soon as the API answers, and if you had it
 * closed (docs/02, closing a DM) the view wouldn't find it and would send you back to
 * Friends.
 */
export function useOpenDirectMessage() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (recipientId: string) =>
      api.post<PrivateChannel>('/api/v1/users/@me/channels', { recipientIds: [recipientId] }),
    onSuccess: (channel) => {
      useGatewayStore.getState().onChannelCreate(channel);
      void queryClient.invalidateQueries({ queryKey: ['users', '@me', 'relationships'] });
    },
  });
}

/**
 * Creates a group with several people.
 *
 * The name is optional: without it, the conversation is called by the names of the people
 * inside, which is what anyone expects before bothering to give it one.
 */
export function useCreateGroup() {
  return useMutation({
    mutationFn: ({ recipientIds, name }: { recipientIds: string[]; name?: string }) =>
      api.post<PrivateChannel>('/api/v1/users/@me/channels', {
        recipientIds,
        ...(name === undefined || name === '' ? {} : { name }),
      }),
  });
}

export function useRenameGroup(channelId: string) {
  return useMutation({
    mutationFn: (name: string | null) =>
      api.patch<PrivateChannel>(`/api/v1/channels/${channelId}`, { name }),
  });
}

export function useAddRecipient(channelId: string) {
  return useMutation({
    mutationFn: (userId: string) =>
      api.put<PrivateChannel>(`/api/v1/channels/${channelId}/recipients/${userId}`, {}),
  });
}

/**
 * Removing someone, or leaving yourself: it's the same call.
 *
 * Whoever leaves sees it disappear from their list as soon as the API answers, without
 * waiting for the `CHANNEL_DELETE` (which also arrives, to all their tabs).
 */
export function useRemoveRecipient(channelId: string) {
  return useMutation({
    mutationFn: (userId: string) =>
      api.delete(`/api/v1/channels/${channelId}/recipients/${userId}`),
    onSuccess: (_response, userId) => {
      const store = useGatewayStore.getState();
      if (userId === store.user?.id) store.onChannelDelete(channelId);
    },
  });
}

/**
 * Closing a DM (docs/02, closing a DM): it leaves your list and comes back as soon as
 * someone writes. As when leaving a group, it's removed when the API answers.
 */
export function useCloseConversation() {
  return useMutation({
    mutationFn: (channelId: string) => api.delete(`/api/v1/channels/${channelId}`),
    onSuccess: (_response, channelId) => {
      useGatewayStore.getState().onChannelDelete(channelId);
    },
  });
}

/**
 * Private conversations: DMs and groups.
 *
 * The list arrives in the `READY` and is kept alive with the gateway events, so there's no
 * periodic query. The client never polls.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { PrivateChannel } from '@klang/client/gateway-store';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';

// The name, the live conversation, opening a DM, leaving a group and closing a DM are
// @klang/client's, shared with the phone (docs/19).
export {
  conversationName,
  useCloseConversation,
  useCreateGroup,
  useOpenDirectMessage,
  usePrivateChannel,
  useRemoveRecipient,
} from '@klang/client/conversations';

export function usePrivateChannels(): PrivateChannel[] {
  return useGatewayStore((state) => state.privateChannels);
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

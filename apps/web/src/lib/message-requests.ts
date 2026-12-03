/**
 * Message requests (Klang 0.0.28, R2; docs/02, "Perfil y privacidad", `request_since`): the first
 * DM of someone who isn't your friend waits in Requests, without counters, sound or notifications,
 * until you accept it (or reply). From there: accept, ignore or block.
 *
 * - **Accept**: `DELETE /users/@me/guilds/:guildId/message-request`. The DM goes to your list;
 *   your other sessions get a `CHANNEL_UPDATE` with `requestSince: null`.
 * - **Ignore**: closing the DM (`DELETE /channels/:id`, docs/02 "Cerrar un MD"). It leaves
 *   Requests and nobody is told; if they write again, it comes back to Requests.
 * - **Block**: the usual block. The API also closes the request for you.
 *
 * Each one is applied here at once, without waiting for the event (it arrives too, to every tab).
 */
import { showToast } from '@klang/ui';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { api } from './api.js';
import { conversationById, useGatewayStore } from './gateway-store.js';
import { notifyFailure } from './menu-actions.js';

/** Accepting a request: out of Requests and into your list. */
export function useAcceptRequest() {
  const { t } = useTranslation('people');
  return useMutation({
    mutationFn: (channelId: string) => {
      const channel = conversationById(useGatewayStore.getState().privateChannels, channelId);
      if (!channel) return Promise.resolve();
      return api.delete(`/api/v1/users/@me/guilds/${channel.guildId}/message-request`);
    },
    onSuccess: (_response, channelId) => {
      const store = useGatewayStore.getState();
      const channel = conversationById(store.privateChannels, channelId);
      if (channel) store.onChannelCreate({ ...channel, requestSince: null });
    },
    onError: (error) => {
      notifyFailure(error, t('messageRequests.failed'));
    },
  });
}

/** Ignoring a request: it's closed for you, and nobody is told. */
export function useIgnoreRequest() {
  const { t } = useTranslation('people');
  return useMutation({
    mutationFn: (channelId: string) => api.delete(`/api/v1/channels/${channelId}`),
    onSuccess: (_response, channelId) => {
      useGatewayStore.getState().onChannelDelete(channelId);
    },
    onError: (error) => {
      notifyFailure(error, t('messageRequests.failed'));
    },
  });
}

/** Blocking whoever sent it: the usual block, and the request leaves with it. */
export function useBlockRequest() {
  const { t } = useTranslation(['people', 'common']);
  return useMutation({
    mutationFn: ({
      userId,
    }: {
      readonly channelId: string;
      readonly userId: string;
      name: string;
    }) => api.put(`/api/v1/users/@me/relationships/${userId}`, { type: 'blocked' }),
    onSuccess: (_response, { channelId, name }) => {
      useGatewayStore.getState().onChannelDelete(channelId);
      showToast(t('common:notices.locked', { name }));
    },
    onError: (error) => {
      notifyFailure(error, t('common:notices.friendshipFailed'));
    },
  });
}

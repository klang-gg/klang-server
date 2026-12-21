/**
 * Message requests (Klang 0.0.28, docs/03 "Solicitudes de mensaje"): a DM from someone who isn't
 * your friend waits in Requests until you accept it or ignore it. The requests and what they
 * change in the store, the same on the web and on the phone; the texts and the toasts are each
 * app's.
 */
import { api } from './api.js';
import { conversationById, useGatewayStore } from './gateway-store.js';

/** Accepting a request: out of Requests and into your list. */
export async function acceptMessageRequest(channelId: string): Promise<void> {
  const channel = conversationById(useGatewayStore.getState().privateChannels, channelId);
  if (!channel) return;
  await api.delete(`/api/v1/users/@me/guilds/${channel.guildId}/message-request`);
  const store = useGatewayStore.getState();
  const current = conversationById(store.privateChannels, channelId);
  if (current) store.onChannelCreate({ ...current, requestSince: null });
}

/** Ignoring a request: it's closed for you, and nobody is told. */
export async function ignoreMessageRequest(channelId: string): Promise<void> {
  await api.delete(`/api/v1/channels/${channelId}`);
  useGatewayStore.getState().onChannelDelete(channelId);
}

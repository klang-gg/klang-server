/**
 * Incoming webhooks in the web (Klang 0.0.23, docs/02, incoming webhooks).
 *
 * Two things: managing them (Server settings › Integrations and Edit channel › Integrations),
 * with the queries the `WEBHOOKS_UPDATE` event invalidates; and painting what they publish,
 * whose author isn't an account but the name and avatar it was published with.
 */
import {
  MAX_WEBHOOKS_PER_CHANNEL,
  MAX_WEBHOOKS_PER_GUILD,
  Permission,
  type Message,
  type Server,
  type UpdateWebhookInput,
  type Webhook,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { uploadWebhookAvatar } from './avatar.js';
import { can } from './servers.js';

export { MAX_WEBHOOKS_PER_CHANNEL, MAX_WEBHOOKS_PER_GUILD };

/** Where the docs explain them (docs.klang.gg, in English). */
export const WEBHOOK_DOCS_URL = 'https://docs.klang.gg/webhooks/';
export const WEBHOOK_GITHUB_DOCS_URL = 'https://docs.klang.gg/webhooks/github/';

export const guildWebhooksKey = (guildId: string) => ['webhooks', 'guild', guildId] as const;
export const channelWebhooksKey = (guildId: string, channelId: string) =>
  ['webhooks', 'channel', guildId, channelId] as const;

/** The server's webhooks the viewer can manage (the API only returns those). */
export function useGuildWebhooks(guildId: string, enabled = true) {
  return useQuery({
    queryKey: guildWebhooksKey(guildId),
    queryFn: () => api.get<Webhook[]>(`/api/v1/guilds/${guildId}/webhooks`),
    enabled,
  });
}

/** One channel's webhooks (Edit channel › Integrations). */
export function useChannelWebhooks(guildId: string, channelId: string, enabled = true) {
  return useQuery({
    queryKey: channelWebhooksKey(guildId, channelId),
    queryFn: () => api.get<Webhook[]>(`/api/v1/channels/${channelId}/webhooks`),
    enabled,
  });
}

/**
 * `WEBHOOKS_UPDATE`: the server's list and that channel's are asked for again if they're
 * open; if not, when they're opened (docs/03, webhooks).
 */
export function onWebhooksUpdate(
  queryClient: QueryClient,
  payload: { readonly guildId: string; readonly channelId: string },
): void {
  void queryClient.invalidateQueries({ queryKey: guildWebhooksKey(payload.guildId) });
  void queryClient.invalidateQueries({
    queryKey: channelWebhooksKey(payload.guildId, payload.channelId),
  });
}

/**
 * What changing a webhook touches: every webhook list (the server's and the channels'), at
 * once and without waiting for the event, which reaches the other tabs.
 */
function useRefresh() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ['webhooks'] });
}

export function useCreateWebhook() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: { readonly channelId: string; readonly name: string }) =>
      api.post<Webhook>(`/api/v1/channels/${input.channelId}/webhooks`, { name: input.name }),
    onSuccess: refresh,
  });
}

export function useUpdateWebhook() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly changes: UpdateWebhookInput }) =>
      api.patch<Webhook>(`/api/v1/webhooks/${input.id}`, input.changes),
    onSuccess: refresh,
  });
}

export function useWebhookAvatar() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: { readonly id: string; readonly file: File }) =>
      uploadWebhookAvatar(input.id, input.file),
    onSuccess: refresh,
  });
}

export function useRegenerateWebhook() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.post<Webhook>(`/api/v1/webhooks/${id}/token`),
    onSuccess: refresh,
  });
}

export function useDeleteWebhook() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/webhooks/${id}`),
    onSuccess: refresh,
  });
}

/** The text channels where the viewer can manage webhooks (the only ones that have them). */
export function manageableWebhookChannels(server: Server) {
  return server.channels.filter(
    (channel) => channel.type === 'text' && can(channel.permissions, Permission.MANAGE_WEBHOOKS),
  );
}

/** Whether Server settings › Integrations is for the viewer: some channel they manage. */
export function managesSomeWebhooks(server: Server): boolean {
  return manageableWebhookChannels(server).length > 0;
}

// --- Painting what they publish ---

/**
 * Who a message says it's from: a webhook's published name, or the person's (with their
 * nickname there, if `nicknameOf` knows it), or `fallback` for an account that no longer
 * exists. One place, so no list says "Deleted user" for a webhook.
 */
export function senderName(
  message: Pick<Message, 'author' | 'webhook'>,
  fallback: string,
  nicknameOf?: (userId: string) => string | null | undefined,
): string {
  if (message.webhook) return message.webhook.name;
  if (message.author) return nicknameOf?.(message.author.id) ?? message.author.displayName;
  return fallback;
}

/** The face a message is painted with: the webhook's avatar, or the person's. */
export function senderAvatar(message: Pick<Message, 'author' | 'webhook'>): {
  readonly name: string;
  readonly src: string | null;
  readonly accentColor: number | null;
} {
  if (message.webhook) {
    return { name: message.webhook.name, src: message.webhook.avatarUrl, accentColor: null };
  }
  return {
    name: message.author?.displayName ?? '?',
    src: message.author?.avatarUrl ?? null,
    accentColor: message.author?.accentColor ?? null,
  };
}

/**
 * Whether two messages are from the same sender, for grouping them: the same person, or the
 * same webhook published with the same name and avatar. A webhook's never groups with a
 * person's, nor with a message whose author was deleted.
 */
export function sameSender(
  a: Pick<Message, 'author' | 'webhook'>,
  b: Pick<Message, 'author' | 'webhook'>,
): boolean {
  if (a.webhook || b.webhook) {
    const [one, other] = [a.webhook, b.webhook];
    if (!one || !other) return false;
    return one.id === other.id && one.name === other.name && one.avatarUrl === other.avatarUrl;
  }
  return a.author?.id === b.author?.id;
}

/**
 * A line that says what a message without text carries, for the places that show it in one
 * line (a quote, a desktop notice, the search): its first rich embed's title or description.
 */
export function richEmbedSummary(message: Pick<Message, 'richEmbeds'>): string | null {
  for (const embed of message.richEmbeds ?? []) {
    const text = embed.title ?? embed.description ?? embed.author?.name ?? embed.footer?.text;
    if (text !== undefined && text.trim() !== '') return text.trim().split('\n', 1)[0] ?? null;
  }
  return null;
}

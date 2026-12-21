/**
 * Discovery (docs/00): the public list of servers, joining without an invite and each
 * server's setting.
 *
 * The list doesn't arrive through the gateway: it belongs to nobody and is seen without a
 * session. It is requested when the page opens and when the search, the category or the
 * sort changes, and it isn't requested again by itself (no polling): the API
 * caches it for a minute and whoever wants the latest comes back in.
 */
import { discoveryJoinFailure } from '@klang/client/discovery';
import type { DiscoverySettings, UpdateDiscoveryInput } from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { api } from './api.js';

// The list and joining from it are @klang/client's, shared with the phone (docs/19).
export {
  discoveryQueryKey,
  useDiscovery,
  useJoinFromDiscovery,
  type DiscoverySearch,
} from '@klang/client/discovery';

/** Why it couldn't join, said in a way that tells you what to do. */
export function useDiscoveryJoinError(): (error: unknown) => string {
  const { t } = useTranslation('discovery');
  return (error) => {
    const failure = discoveryJoinFailure(error);
    switch (failure.kind) {
      case 'noLongerListed':
        return t('errors.noLongerListed');
      case 'banned':
        return t('errors.banned');
      case 'tooManyServers':
        return t('errors.tooManyServers', { max: failure.max });
      case 'tooManyAttempts':
        return t('errors.tooManyAttempts');
      case 'asSaid':
        return failure.message;
      case 'other':
        return t('errors.other');
    }
  };
}

const settingsKey = (guildId: string) => ['discovery', 'settings', guildId] as const;

export function useDiscoverySettings(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: settingsKey(guildId),
    queryFn: () => api.get<DiscoverySettings>(`/api/v1/guilds/${guildId}/discovery`),
    enabled,
  });
}

export function useSaveDiscoverySettings(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (settings: UpdateDiscoveryInput) =>
      api.patch<DiscoverySettings>(`/api/v1/guilds/${guildId}/discovery`, settings),
    onSuccess: (settings) => {
      queryClient.setQueryData(settingsKey(guildId), settings);
    },
  });
}

/**
 * The server chosen in Discovery before signing in, kept in this tab (`sessionStorage`)
 * until coming back: then it's joined (docs/09, one-click join). Never from the URL: a
 * `?join=` in a link was enough to put whoever opened it in any listed server.
 */
const JOIN_INTENT_KEY = 'klang.discovery.join';
/** Long enough to sign up and verify the email; an old choice isn't one anymore. */
const JOIN_INTENT_TTL_MS = 30 * 60 * 1000;

export function rememberJoinIntent(guildId: string): void {
  try {
    sessionStorage.setItem(JOIN_INTENT_KEY, JSON.stringify({ guildId, at: Date.now() }));
  } catch {
    // Without storage: on coming back the card is there and one more click joins.
  }
}

/** The server chosen before signing in, if it's recent; it's read only once. */
export function takeJoinIntent(now = Date.now()): string | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(JOIN_INTENT_KEY);
    sessionStorage.removeItem(JOIN_INTENT_KEY);
  } catch {
    return null;
  }
  return parseJoinIntent(raw, now);
}

export function parseJoinIntent(raw: string | null, now: number): string | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const { guildId, at } = value as { guildId?: unknown; at?: unknown };
    if (typeof guildId !== 'string' || !/^\d{1,20}$/.test(guildId)) return null;
    if (typeof at !== 'number' || now - at > JOIN_INTENT_TTL_MS || at > now) return null;
    return guildId;
  } catch {
    return null;
  }
}

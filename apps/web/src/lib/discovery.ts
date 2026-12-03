/**
 * Discovery (docs/00): the public list of servers, joining without an invite and each
 * server's setting.
 *
 * The list doesn't arrive through the gateway: it belongs to nobody and is seen without a
 * session. It is requested when the page opens and when the search, the category or the
 * sort changes, and it isn't requested again by itself (no polling): the API
 * caches it for a minute and whoever wants the latest comes back in.
 */
import {
  ErrorCode,
  MAX_SERVERS_PER_USER,
  type DiscoverySettings,
  type DiscoveryCategory,
  type DiscoverySort,
  type DiscoveryPage,
  type Server,
  type UpdateDiscoveryInput,
} from '@klang/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { ApiRequestError, api } from './api.js';

export interface DiscoverySearch {
  readonly q?: string | undefined;
  readonly category?: DiscoveryCategory | undefined;
  readonly sort?: DiscoverySort | undefined;
}

export const discoveryQueryKey = (search: DiscoverySearch) =>
  ['discovery', search.q ?? '', search.category ?? '', search.sort ?? 'members'] as const;

export function useDiscovery(search: DiscoverySearch) {
  return useInfiniteQuery({
    queryKey: discoveryQueryKey(search),
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams();
      if (search.q) query.set('q', search.q);
      if (search.category) query.set('category', search.category);
      if (search.sort && search.sort !== 'members') query.set('sort', search.sort);
      if (pageParam) query.set('cursor', pageParam);
      const text = query.toString();
      return api.get<DiscoveryPage>(`/api/v1/discovery/guilds${text ? `?${text}` : ''}`);
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // The same as the API's cache: coming back to the page within the minute doesn't repeat it.
    staleTime: 60_000,
    // When the filter changes, the previous results stay in view until the new ones arrive:
    // without that the grid emptied and filled again with every letter.
    placeholderData: (previous) => previous,
  });
}

/** Join a server from Discovery, without an invite. */
export function useJoinFromDiscovery() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (guildId: string) => api.put<Server>(`/api/v1/guilds/${guildId}/members/@me`),
    onSuccess: () => {
      // The cards count one more the next time they're requested.
      void queryClient.invalidateQueries({ queryKey: ['discovery'], refetchType: 'none' });
    },
  });
}

/** Why it couldn't join, said in a way that tells you what to do. */
export function useDiscoveryJoinError(): (error: unknown) => string {
  const { t } = useTranslation('discovery');
  return (error) => {
    if (error instanceof ApiRequestError) {
      if (error.code === ErrorCode.UNKNOWN_GUILD) return t('errors.noLongerListed');
      if (error.code === ErrorCode.MISSING_ACCESS) return t('errors.banned');
      if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
        return t('errors.tooManyServers', { max: MAX_SERVERS_PER_USER });
      }
      if (error.code === ErrorCode.RATE_LIMITED) return t('errors.tooManyAttempts');
      // The pause and the account age (docs/02): the error's text already says when.
      if (error.code === ErrorCode.JOINS_PAUSED || error.code === ErrorCode.ACCOUNT_TOO_NEW) {
        return error.message;
      }
      if (error.status === 0) return error.message;
    }
    return t('errors.other');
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

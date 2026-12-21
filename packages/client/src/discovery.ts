/**
 * Discovery (docs/00): the public list of servers and joining one without an invite, shared by
 * the web's `/discover` and the phone's Discover screen (docs/19, M1-P).
 *
 * The list doesn't arrive through the gateway: it belongs to nobody and is seen without a
 * session. It's requested when the screen opens and when the search, the category or the sort
 * changes, and it isn't requested again by itself (no polling): the API caches it for a minute
 * and whoever wants the latest comes back in. Servers with an adult channel never appear in it
 * (the API leaves them out, docs/02), on any client.
 */
import {
  ErrorCode,
  MAX_SERVERS_PER_USER,
  type DiscoveryCategory,
  type DiscoveryPage,
  type DiscoverySort,
  type Server,
} from '@klang/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';

import { ApiRequestError, api } from './api.js';

export interface DiscoverySearch {
  readonly q?: string | undefined;
  readonly category?: DiscoveryCategory | undefined;
  readonly sort?: DiscoverySort | undefined;
}

export const discoveryQueryKey = (search: DiscoverySearch) =>
  ['discovery', search.q ?? '', search.category ?? '', search.sort ?? 'members'] as const;

/** The page's address: only what differs from the default, as the web's URL does. */
export function discoveryPath(search: DiscoverySearch, cursor: string | null): string {
  const query = new URLSearchParams();
  if (search.q) query.set('q', search.q);
  if (search.category) query.set('category', search.category);
  if (search.sort && search.sort !== 'members') query.set('sort', search.sort);
  if (cursor) query.set('cursor', cursor);
  const text = query.toString();
  return `/api/v1/discovery/guilds${text ? `?${text}` : ''}`;
}

export function useDiscovery(search: DiscoverySearch) {
  return useInfiniteQuery({
    queryKey: discoveryQueryKey(search),
    queryFn: ({ pageParam }) => api.get<DiscoveryPage>(discoveryPath(search, pageParam)),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // The same as the API's cache: coming back to the page within the minute doesn't repeat it.
    staleTime: 60_000,
    // When the filter changes, the previous results stay in view until the new ones arrive:
    // without that the list emptied and filled again with every letter.
    placeholderData: (previous) => previous,
  });
}

/** `PUT /guilds/:id/members/@me`: joining a server listed in Discovery, without an invite. */
export function joinFromDiscovery(guildId: string): Promise<Server> {
  return api.put<Server>(`/api/v1/guilds/${guildId}/members/@me`);
}

export function useJoinFromDiscovery() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: joinFromDiscovery,
    onSuccess: () => {
      // The cards count one more the next time they're requested.
      void queryClient.invalidateQueries({ queryKey: ['discovery'], refetchType: 'none' });
    },
  });
}

/** Why it couldn't join from Discovery; each app says it with `discovery`'s `errors.*`. */
export type DiscoveryJoinFailure =
  | { readonly kind: 'noLongerListed' }
  | { readonly kind: 'banned' }
  | { readonly kind: 'tooManyServers'; readonly max: number }
  | { readonly kind: 'tooManyAttempts' }
  /** The joins' pause and the account's age (docs/02), or offline: the error's text says it. */
  | { readonly kind: 'asSaid'; readonly message: string }
  | { readonly kind: 'other' };

export function discoveryJoinFailure(error: unknown): DiscoveryJoinFailure {
  if (error instanceof ApiRequestError) {
    if (error.code === ErrorCode.UNKNOWN_GUILD) return { kind: 'noLongerListed' };
    if (error.code === ErrorCode.MISSING_ACCESS) return { kind: 'banned' };
    if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
      return { kind: 'tooManyServers', max: MAX_SERVERS_PER_USER };
    }
    if (error.code === ErrorCode.RATE_LIMITED) return { kind: 'tooManyAttempts' };
    if (
      error.code === ErrorCode.JOINS_PAUSED ||
      error.code === ErrorCode.ACCOUNT_TOO_NEW ||
      error.status === 0
    ) {
      return { kind: 'asSaid', message: error.message };
    }
  }
  return { kind: 'other' };
}

/**
 * A channel's threads lists (docs/02, threads): the active ones and the inactive ones (7 days
 * without messages), by pages. Shared by the web (the threads button) and the phone (the threads
 * screen, docs/19). The threads they bring go into the store, so each row reads its own there.
 */
import type { Thread, ThreadList } from '@klang/shared';
import { useInfiniteQuery, useQuery, type QueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

export function threadListKey(channelId: string, active: boolean): readonly unknown[] {
  return ['channels', channelId, 'threads', active ? 'active' : 'inactive'];
}

/** A channel's active threads (up to 100), when its threads list is open. */
export function useActiveThreads(channelId: string, enabled: boolean) {
  return useQuery({
    queryKey: threadListKey(channelId, true),
    queryFn: async (): Promise<readonly Thread[]> => {
      const list = await api.get<ThreadList>(`/api/v1/channels/${channelId}/threads?active=true`);
      useGatewayStore.getState().rememberThreads(list.threads);
      return list.threads;
    },
    enabled,
    // The list is asked for each time it opens: what changes between openings is cheap to ask.
    staleTime: 0,
  });
}

/** A channel's inactive threads, by pages (cursor: the last one's `lastMessageId`). */
export function useInactiveThreads(channelId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: threadListKey(channelId, false),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const query = pageParam === null ? '' : `?before=${pageParam}`;
      const list = await api.get<ThreadList>(`/api/v1/channels/${channelId}/threads${query}`);
      useGatewayStore.getState().rememberThreads(list.threads);
      return list;
    },
    getNextPageParam: (last) =>
      last.hasMore ? (last.threads.at(-1)?.lastMessageId ?? undefined) : undefined,
    enabled,
    staleTime: 0,
  });
}

/** After opening or deleting one, the open lists are asked again. */
export function refreshThreadLists(queryClient: QueryClient, channelId: string): void {
  void queryClient.invalidateQueries({ queryKey: ['channels', channelId, 'threads'] });
}

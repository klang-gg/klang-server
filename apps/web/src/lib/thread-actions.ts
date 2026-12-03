/**
 * What's done with threads against the API (docs/02, threads; docs/09, the routes): opening
 * one, its lists, renaming, locking, deleting and following. What changes arrives through the
 * gateway too (`THREAD_*`); here the response is put in the store right away, so the one who
 * did it doesn't wait for the event.
 */
import type { Thread, ThreadList } from '@klang/shared';
import { useInfiniteQuery, useQuery, type QueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { useOpenThread } from './threads.js';

function remember(thread: Thread, following?: boolean): Thread {
  const store = useGatewayStore.getState();
  store.rememberThreads([thread]);
  if (following !== undefined) {
    store.onThreadFollow({
      threadId: thread.id,
      guildId: thread.guildId,
      parentId: thread.parentId,
      following,
      ...(following ? { thread } : {}),
    });
  }
  return thread;
}

/** Opens a thread from a message (same id) and shows it in the panel. */
export async function createThreadFromMessage(
  guildId: string,
  channelId: string,
  messageId: string,
  name: string,
): Promise<Thread> {
  const thread = await api.post<Thread>(
    `/api/v1/channels/${channelId}/messages/${messageId}/threads`,
    { name },
  );
  remember(thread, true);
  useOpenThread.getState().openThread(guildId, thread.id);
  return thread;
}

/** Opens a standalone thread (its notice goes to the channel) and shows it in the panel. */
export async function createStandaloneThread(
  guildId: string,
  channelId: string,
  name: string,
  /** Its first message: sent before the panel opens, so its first page already has it. */
  firstMessage?: string,
): Promise<Thread> {
  const thread = await api.post<Thread>(`/api/v1/channels/${channelId}/threads`, { name });
  remember(thread, true);
  if (firstMessage !== undefined && firstMessage !== '') {
    await api.post(`/api/v1/channels/${thread.id}/messages`, { content: firstMessage });
  }
  useOpenThread.getState().openThread(guildId, thread.id);
  return thread;
}

/** Renames or locks a thread. */
export async function updateThread(
  threadId: string,
  changes: { readonly name?: string; readonly locked?: boolean },
): Promise<Thread> {
  return remember(await api.patch<Thread>(`/api/v1/channels/${threadId}`, changes));
}

/** Deletes a thread (`MANAGE_THREADS`). The panel closes with its `THREAD_DELETE`. */
export async function deleteThread(threadId: string): Promise<void> {
  await api.delete(`/api/v1/channels/${threadId}`);
}

/** Follows or unfollows a thread. */
export async function setFollowingThread(thread: Thread, following: boolean): Promise<void> {
  // Right away: the button doesn't wait for the round trip; if it fails, it goes back.
  remember(thread, following);
  try {
    await (following
      ? api.put(`/api/v1/channels/${thread.id}/members/@me`)
      : api.delete(`/api/v1/channels/${thread.id}/members/@me`));
  } catch (error) {
    remember(thread, !following);
    throw error;
  }
}

export function threadListKey(channelId: string, active: boolean): readonly unknown[] {
  return ['channels', channelId, 'threads', active ? 'active' : 'inactive'];
}

/** A channel's active threads (up to 100), when its threads list is open. */
export function useActiveThreads(channelId: string, enabled: boolean) {
  return useQuery({
    queryKey: threadListKey(channelId, true),
    queryFn: async () => {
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

/**
 * What's done with a thread against the API (docs/02, threads; docs/09, the routes), shared by
 * the web and the phone (docs/19): opening one from a message, renaming, locking, deleting and
 * following it, and the message it was born from. What changes arrives through the gateway too
 * (`THREAD_*`); here the response is put in the store right away, so the one who did it doesn't
 * wait for the event. Showing it (the web's panel, the phone's chat) is each app's.
 */
import type { Message, Thread } from '@klang/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { messagesKey, type MessagePages } from './messages.js';
import { starterMessageIn } from './threads.js';

/** Puts a thread in the store, and whether you follow it if that's known. */
export function rememberThread(thread: Thread, following?: boolean): Thread {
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

/** Opens a thread from a message (same id); whoever opens it follows it. */
export async function createThreadFromMessage(
  channelId: string,
  messageId: string,
  name: string,
): Promise<Thread> {
  const thread = await api.post<Thread>(
    `/api/v1/channels/${channelId}/messages/${messageId}/threads`,
    { name },
  );
  return rememberThread(thread, true);
}

/** Renames or locks a thread. */
export async function updateThread(
  threadId: string,
  changes: { readonly name?: string; readonly locked?: boolean },
): Promise<Thread> {
  return rememberThread(await api.patch<Thread>(`/api/v1/channels/${threadId}`, changes));
}

/** Deletes a thread (`MANAGE_THREADS`). Whoever shows it lets go of it with its `THREAD_DELETE`. */
export async function deleteThread(threadId: string): Promise<void> {
  await api.delete(`/api/v1/channels/${threadId}`);
}

/** Follows or unfollows a thread. */
export async function setFollowingThread(thread: Thread, following: boolean): Promise<void> {
  // Right away: the button doesn't wait for the round trip; if it fails, it goes back.
  rememberThread(thread, following);
  try {
    await (following
      ? api.put(`/api/v1/channels/${thread.id}/members/@me`)
      : api.delete(`/api/v1/channels/${thread.id}/members/@me`));
  } catch (error) {
    rememberThread(thread, !following);
    throw error;
  }
}

/** Whether you follow a thread (a fine subscription: only its own change repaints). */
export function useFollowingThread(threadId: string): boolean {
  return useGatewayStore((state) => state.followedThreads[threadId] === true);
}

export function starterMessageKey(parentId: string, threadId: string): readonly unknown[] {
  return ['channels', parentId, 'starter', threadId];
}

/**
 * The message a thread was born from (same id), shown on top of it: from its channel's history
 * if it's loaded, or asked for once (`around`, one message). It isn't copied into the thread.
 * `null`: there's none (a standalone thread). Without a channel yet (`''`), nothing is asked.
 */
export function useStarterMessage(parentId: string, threadId: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: starterMessageKey(parentId, threadId),
    queryFn: async (): Promise<Message | null> => {
      const loaded = starterMessageIn(
        queryClient.getQueryData<MessagePages>(messagesKey(parentId)),
        threadId,
      );
      if (loaded) return loaded;
      const page = await api.get<Message[]>(
        `/api/v1/channels/${parentId}/messages?around=${threadId}&limit=1`,
      );
      return page.find((message) => message.id === threadId) ?? null;
    },
    enabled: parentId !== '',
    staleTime: Infinity,
  });
}

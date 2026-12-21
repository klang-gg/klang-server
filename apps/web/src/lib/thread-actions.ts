/**
 * What's done with threads against the API (docs/02, threads; docs/09, the routes): opening
 * one, its lists, renaming, locking, deleting and following. What changes arrives through the
 * gateway too (`THREAD_*`); here the response is put in the store right away, so the one who
 * did it doesn't wait for the event. What the phone does too lives in @klang/client (docs/19);
 * here, what opens the web's panel.
 */
import {
  createThreadFromMessage as createFromMessage,
  rememberThread as remember,
} from '@klang/client/thread-actions';
import type { Thread } from '@klang/shared';

import { api } from './api.js';
import { useOpenThread } from './threads.js';

/** Opens a thread from a message (same id) and shows it in the panel. */
export async function createThreadFromMessage(
  guildId: string,
  channelId: string,
  messageId: string,
  name: string,
): Promise<Thread> {
  const thread = await createFromMessage(channelId, messageId, name);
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

// Renaming, locking, deleting and following are @klang/client's, shared with the phone (docs/19).
// The panel closes with a deleted thread's `THREAD_DELETE`.
export { deleteThread, setFollowingThread, updateThread } from '@klang/client/thread-actions';

// The lists are @klang/client's, shared with the phone (docs/19).
export {
  refreshThreadLists,
  threadListKey,
  useActiveThreads,
  useInactiveThreads,
} from '@klang/client/thread-lists';

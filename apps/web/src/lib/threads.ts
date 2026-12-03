/**
 * Public threads in the client (Klang 0.0.24, docs/02 and docs/03, threads).
 *
 * A thread is a channel: its messages live in the same message cache as any channel's
 * (`messagesKey(threadId)`), its unreads in `readStates`/`lastMessages`. What's specific is
 * here:
 *
 * - **What's known of each thread** (`threads` in the gateway store): from the `READY` (the
 *   followed ones), the events, the lists, the pages of messages (each message with a thread
 *   carries its summary) and the search. A message's “N replies” reads from there, so a
 *   message in a thread moves the number without touching the parent's cache.
 * - **Which ones you follow** (`followedThreads`): the followed active ones go under their
 *   channel in the list, with their unreads, and count for the server like a channel.
 * - **Which one is open** (`useOpenThread`): the side panel, apart from the gateway store (it's
 *   UI, not real time).
 *
 * The pure functions are tested (threads.test.ts).
 */
import {
  isThreadActive,
  MessageFlag,
  type Message,
  type MessageThread,
  type Thread,
} from '@klang/shared';
import { create } from 'zustand';

/** What the store keeps of the threads. */
export interface ThreadsState {
  readonly threads: Readonly<Record<string, Thread>>;
  readonly followedThreads: Readonly<Record<string, true>>;
}

/**
 * Puts a thread in the map, merged with what was known: a summary (from a message) doesn't
 * know who opened it, so it doesn't erase it. The same object if nothing changes, so the rows
 * subscribed to it don't repaint.
 */
export function withThread(
  threads: Readonly<Record<string, Thread>>,
  incoming: Thread,
): Readonly<Record<string, Thread>> {
  const existing = threads[incoming.id];
  const { following: _following, ...fields } = incoming;
  const merged: Thread = {
    ...existing,
    ...fields,
    ownerId: incoming.ownerId ?? existing?.ownerId ?? null,
  };
  if (existing && sameThread(existing, merged)) return threads;
  return { ...threads, [incoming.id]: merged };
}

function sameThread(a: Thread, b: Thread): boolean {
  return (
    a.name === b.name &&
    a.locked === b.locked &&
    a.messageCount === b.messageCount &&
    a.lastMessageId === b.lastMessageId &&
    a.ownerId === b.ownerId &&
    a.parentId === b.parentId &&
    a.guildId === b.guildId
  );
}

/** A thread from a message's summary (its id is the message's, and so is its channel). */
export function threadFromMessage(message: Message): Thread | null {
  const summary: MessageThread | undefined = message.thread;
  if (!summary) return null;
  return {
    id: summary.id,
    guildId: message.guildId,
    parentId: message.channelId,
    name: summary.name,
    ownerId: null,
    locked: summary.locked,
    messageCount: summary.messageCount,
    lastMessageId: summary.lastMessageId,
  };
}

/**
 * A message written in a known thread: one more reply, and its last activity. If the thread
 * isn't known, nothing (its message isn't loaded anywhere either).
 */
export function withThreadMessage(
  threads: Readonly<Record<string, Thread>>,
  threadId: string,
  messageId: string,
  delta: 1 | -1,
): Readonly<Record<string, Thread>> {
  const thread = threads[threadId];
  if (!thread) return threads;
  const later =
    delta === 1 &&
    (thread.lastMessageId === null || BigInt(messageId) > BigInt(thread.lastMessageId));
  return {
    ...threads,
    [threadId]: {
      ...thread,
      messageCount: Math.max(0, thread.messageCount + delta),
      lastMessageId: later ? messageId : thread.lastMessageId,
    },
  };
}

/**
 * The active threads you follow under a channel, the latest activity first: what the
 * channel list paints under it. Ids, so the list only repaints if they or their order change.
 */
export function followedThreadIdsOf(
  state: ThreadsState,
  parentId: string,
  now: number = Date.now(),
): string[] {
  return Object.keys(state.followedThreads)
    .flatMap((id) => {
      const thread = state.threads[id];
      return thread?.parentId === parentId && isThreadActive(thread.lastMessageId, now)
        ? [thread]
        : [];
    })
    .sort((a, b) => compareIds(b.lastMessageId, a.lastMessageId))
    .map((thread) => thread.id);
}

/**
 * The active threads you follow in a server, of the channels in its view (the ones you see):
 * they count for the server's unreads and mentions like its channels.
 */
export function followedThreadsIn(
  state: ThreadsState,
  guildId: string,
  visibleChannels: ReadonlySet<string>,
  now: number = Date.now(),
): Thread[] {
  return Object.keys(state.followedThreads).flatMap((id) => {
    const thread = state.threads[id];
    return thread?.guildId === guildId &&
      visibleChannels.has(thread.parentId) &&
      isThreadActive(thread.lastMessageId, now)
      ? [thread]
      : [];
  });
}

/**
 * Some channels and the active threads you follow in them (docs/02, threads). It's what
 * "Mark as read" on a channel, a category or a server has to read: those threads show under
 * their channel with their unreads and count for the server, so leaving them out left the
 * server's dot on after marking it read.
 */
export function withFollowedThreads(
  state: ThreadsState,
  channelIds: readonly string[],
  now: number = Date.now(),
): string[] {
  const parents = new Set(channelIds);
  const threads = Object.keys(state.followedThreads).filter((id) => {
    const thread = state.threads[id];
    return (
      thread !== undefined &&
      parents.has(thread.parentId) &&
      isThreadActive(thread.lastMessageId, now)
    );
  });
  return threads.length === 0 ? [...channelIds] : [...channelIds, ...threads];
}

function compareIds(a: string | null, b: string | null): number {
  const x = BigInt(a ?? '0');
  const y = BigInt(b ?? '0');
  return x === y ? 0 : x > y ? 1 : -1;
}

/** The followed threads of the `READY`, as the store keeps them. */
export function threadsFromReady(
  guilds: readonly { readonly id: string; readonly threads?: readonly Thread[] | undefined }[],
  known: Readonly<Record<string, Thread>> = {},
): ThreadsState {
  // What was already known stays, from the servers that are still yours: the startup asks for
  // the open channel's messages alongside the connection, and their threads (which you may not
  // follow) are stored before this READY arrives. Replacing them left the “N replies” painted
  // from the message but its thread unknown, so it couldn't open (nor be read). Which ones you
  // follow, though, is only what the READY says.
  const guildIds = new Set(guilds.map((guild) => guild.id));
  let threads: Readonly<Record<string, Thread>> = Object.fromEntries(
    Object.entries(known).filter(([, thread]) => guildIds.has(thread.guildId)),
  );
  const followedThreads: Record<string, true> = {};
  for (const guild of guilds) {
    for (const thread of guild.threads ?? []) {
      threads = withThread(threads, thread);
      followedThreads[thread.id] = true;
    }
  }
  return { threads, followedThreads };
}

/** A message's thread (its “N replies”): the store's if it's known, else its own summary. */
export function messageThreadOf(
  message: Pick<Message, 'id' | 'flags' | 'thread' | 'channelId'>,
  threads: Readonly<Record<string, Thread>>,
): MessageThread | null {
  const known = threads[message.id];
  if (known?.parentId === message.channelId) return known;
  if ((message.flags & MessageFlag.HAS_THREAD) === 0) return null;
  return message.thread ?? null;
}

// --- The open thread (the side panel) ---

interface OpenThreadState {
  /** The open thread, and in which server: the panel shows it next to its channel. */
  readonly open: { readonly guildId: string; readonly threadId: string } | null;
  readonly openThread: (guildId: string, threadId: string) => void;
  readonly closeThread: () => void;
}

export const useOpenThread = create<OpenThreadState>((set) => ({
  open: null,
  openThread: (guildId, threadId) => {
    set({ open: { guildId, threadId } });
  },
  closeThread: () => {
    set({ open: null });
  },
}));

/** Closes the panel if it shows that thread (it was deleted, or you lost access). */
export function closeThreadIf(threadId: string): void {
  if (useOpenThread.getState().open?.threadId === threadId) useOpenThread.getState().closeThread();
}

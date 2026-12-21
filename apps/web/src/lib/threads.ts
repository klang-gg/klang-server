/**
 * The open thread (Klang 0.0.24, docs/02 and docs/03, threads): the side panel, apart from the
 * gateway store (it's UI, not real time). What's known of each thread and which ones you follow
 * is the client's, in @klang/client/threads.
 */
import { create } from 'zustand';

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

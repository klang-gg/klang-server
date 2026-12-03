/**
 * Link previews on the client (docs/02, `messages.embeds`).
 *
 * What's here isn't painted: when a preview is expected (to reserve its space), which video
 * is playing (one at a time) and removing them from a message.
 */
import { MessageFlag, urlsForEmbeds, embedsSuppressed, type Message } from '@klang/shared';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';
import { isPending, updateMessagePages } from './messages.js';

/**
 * How long, at most, to wait for the previews of a just-sent message to arrive: what the API
 * takes to fetch the page (5 s at most) and a bit more. If they don't arrive (the API
 * restarted halfway), the space stops being reserved.
 */
export const EMBED_WAIT_MS = 8000;

/** The app's own origins: their links don't get a generic preview. */
function ownOrigins(): string[] {
  return typeof window === 'undefined' ? [] : [window.location.origin];
}

/**
 * The links of a message whose preview is on its way: those that ask for one, if the server
 * hasn't computed them yet (`embeds: null`). Empty if there's nothing to wait for.
 */
export function expectedEmbedLinks(message: Message): string[] {
  if (message.embeds !== null || message.deletedAt !== null) return [];
  if (embedsSuppressed(message.flags)) return [];
  return urlsForEmbeds(message.content, ownOrigins());
}

/** How long a message still has to wait for its previews, in ms (0: none). */
export function remainingEmbedWait(message: Message, now = Date.now()): number {
  // Your own unconfirmed one always waits: it hasn't gone out yet.
  if (isPending(message)) return EMBED_WAIT_MS;
  return Math.max(0, Date.parse(message.createdAt) + EMBED_WAIT_MS - now);
}

// --- One video at a time ---

interface Player {
  /** The video playing (`message:index`), or null. */
  readonly playing: string | null;
  play: (key: string) => void;
  stop: (key: string) => void;
}

/**
 * Which preview video is playing. When another one is played, the previous one goes back to
 * its thumbnail (its `<iframe>` unmounts, and the sound with it): never two at a time.
 */
export const useEmbedPlayer = create<Player>()((set) => ({
  playing: null,
  play: (key) => {
    set({ playing: key });
  },
  stop: (key) => {
    set((state) => (state.playing === key ? { playing: null } : state));
  },
}));

// --- Removing them ---

/** Changes a cached message's previews, and returns how they were. */
function setPreviews(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  change: (message: Message) => Pick<Message, 'embeds' | 'flags'>,
): Pick<Message, 'embeds' | 'flags'> | null {
  let before: Pick<Message, 'embeds' | 'flags'> | null = null;
  updateMessagePages(queryClient, channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) => {
              if (message.id !== messageId) return message;
              before = { embeds: message.embeds, flags: message.flags };
              return { ...message, ...change(message) };
            }),
          ),
        }
      : cache,
  );
  return before;
}

/**
 * "Remove previews" of a message (the author or whoever manages messages). They're
 * removed at once; if the API says no, they come back as they were.
 */
export function useSuppressEmbeds(channelId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (messageId: string) =>
      api.delete(`/api/v1/channels/${channelId}/messages/${messageId}/embeds`),
    onMutate: (messageId) => ({
      before: setPreviews(queryClient, channelId, messageId, (message) => ({
        embeds: [],
        flags: message.flags | MessageFlag.SUPPRESS_EMBEDS,
      })),
    }),
    // Only that message's change goes back: whatever else arrived meanwhile stays.
    onError: (_error, messageId, context) => {
      const before = context?.before;
      if (before) setPreviews(queryClient, channelId, messageId, () => before);
    },
  });
}

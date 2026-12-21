/**
 * Link previews on the client (docs/02, `messages.embeds`).
 *
 * What's here isn't painted: when a preview is expected (to reserve its space), which video
 * is playing (one at a time) and removing them from a message.
 */
import { expectedEmbedLinks as expectedLinks } from '@klang/client/embeds';
import type { Message } from '@klang/shared';
import { create } from 'zustand';

export { EMBED_WAIT_MS, remainingEmbedWait } from '@klang/client/embeds';

/** The app's own origins: their links don't get a generic preview. */
function ownOrigins(): string[] {
  return typeof window === 'undefined' ? [] : [window.location.origin];
}

/**
 * The links of a message whose preview is on its way: those that ask for one, if the server
 * hasn't computed them yet (`embeds: null`). Empty if there's nothing to wait for.
 */
export function expectedEmbedLinks(message: Message): string[] {
  return expectedLinks(message, ownOrigins());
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

/** "Remove previews" of a message, shared with the phone (@klang/client/messages). */
export { useSuppressEmbeds } from '@klang/client/messages';

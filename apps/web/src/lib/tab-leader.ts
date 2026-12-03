/**
 * What you have in front of you and, with several Klang tabs open, which one notifies.
 *
 * Each tab has its own gateway connection and each one gets every message: without agreeing,
 * they'd all sound at once and one system notification per tab would show. **The last one
 * that was in front** notifies: if any has the focus, it's that one (it's the last one that
 * gained it); if not, the one that had it before you went to something else, which is where
 * you'll come back. This was chosen and not "the oldest" (which a Web Locks lock would give)
 * because whoever looks at a tab expects the sound and the notification to be that tab's: the
 * conversation it has open decides whether it sounds, and clicking the notification must take
 * them there.
 *
 * They agree through a `BroadcastChannel` (only between tabs of the same browser and the same
 * origin, without a server or storage): each one tells when it was last in front when it
 * opens, when it gains the focus and when it closes, and they all know which is the last one
 * without asking anyone at the moment of the message. Without `BroadcastChannel` (or in the
 * desktop app, which is a single window) each tab notifies on its own.
 */
import { platform } from '@klang/shared';
import { useSyncExternalStore } from 'react';

const desktop = platform.desktop();

/**
 * What the tabs tell each other. `at`: when it was last in front (0: never). These fields and
 * values travel between tabs that may run different versions: they're wire (up to 0.0.19 they
 * were in Spanish, on `klang:pestana-que-avisa`; a 0.0.20 tab also talks on this one).
 */
export type TabLeaderMessage =
  | { readonly type: 'hello'; readonly id: string; readonly at: number }
  | { readonly type: 'here'; readonly id: string; readonly at: number }
  | { readonly type: 'front'; readonly id: string; readonly at: number }
  | { readonly type: 'bye'; readonly id: string };

/** What's needed of a `BroadcastChannel`. In the tests, a fake one. */
export interface TabLeaderChannel {
  postMessage(message: TabLeaderMessage): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  close(): void;
}

export interface TabLeaderElection {
  /** Whether this tab is the one that notifies now. */
  readonly isTabLeader: () => boolean;
  /** This tab has just come to the front (focus, or visible with focus). */
  readonly cameToFront: () => void;
  /** It closes: the others stop counting on it. */
  readonly leave: () => void;
}

function isMessage(data: unknown): data is TabLeaderMessage {
  if (typeof data !== 'object' || data === null) return false;
  const { type, id } = data as { type?: unknown; id?: unknown };
  return typeof id === 'string' && ['hello', 'here', 'front', 'bye'].includes(String(type));
}

/**
 * The election, without a window: the channel, this tab's id, the clock and whether it's
 * already in front when it opens. A tab opened in the background (with the mouse wheel)
 * counts as "never in front" until you look at it: otherwise, it would take the notifications
 * of the one you're looking at. On a tie (none has been in front), the highest id wins, the
 * same for all.
 */
export function createTabLeaderElection(dependencies: {
  readonly channel: TabLeaderChannel | null;
  readonly id: string;
  readonly now: () => number;
  readonly inFrontOnOpen: boolean;
}): TabLeaderElection {
  const { channel, id, now } = dependencies;
  /** When each tab was in front, this one included. */
  const tabs = new Map<string, number>([[id, dependencies.inFrontOnOpen ? now() : 0]]);

  if (channel) {
    channel.onmessage = ({ data }) => {
      if (!isMessage(data) || data.id === id) return;
      if (data.type === 'bye') {
        tabs.delete(data.id);
        return;
      }
      tabs.set(data.id, data.at);
      // A new one doesn't know about the ones that were already there: it's told.
      if (data.type === 'hello') channel.postMessage({ type: 'here', id, at: tabs.get(id) ?? 0 });
    };
    channel.postMessage({ type: 'hello', id, at: tabs.get(id) ?? 0 });
  }

  return {
    isTabLeader: () => {
      let winner = id;
      let winnerAt = tabs.get(id) ?? 0;
      for (const [other, at] of tabs) {
        if (at > winnerAt || (at === winnerAt && other > winner)) {
          winner = other;
          winnerAt = at;
        }
      }
      return winner === id;
    },
    cameToFront: () => {
      const at = now();
      tabs.set(id, at);
      channel?.postMessage({ type: 'front', id, at });
    },
    leave: () => {
      channel?.postMessage({ type: 'bye', id });
      channel?.close();
    },
  };
}

// --- In the real browser ---

/**
 * Whether the window is in front: visible and focused. On desktop the main process tells it
 * through the bridge (`ventanaEnfocada`), which knows about the tray and minimized state.
 */
export function isWindowFocused(): boolean {
  if (desktop) return desktop.isWindowFocused();
  return document.visibilityState === 'visible' && document.hasFocus();
}

function subscribeToWindowFocused(notify: () => void): () => void {
  // On desktop, the focus is told by the main process through the bridge and arrives a bit
  // after the page's event: it's checked again a moment later.
  let late: ReturnType<typeof setTimeout> | undefined;
  const onChange = (): void => {
    notify();
    clearTimeout(late);
    late = setTimeout(notify, 100);
  };
  window.addEventListener('focus', onChange);
  window.addEventListener('blur', onChange);
  document.addEventListener('visibilitychange', onChange);
  return () => {
    clearTimeout(late);
    window.removeEventListener('focus', onChange);
    window.removeEventListener('blur', onChange);
    document.removeEventListener('visibilitychange', onChange);
  };
}

/**
 * `isWindowFocused()` for painting: it changes when going to another window (a game) and when
 * coming back. It's what decides whether what arrives in the open conversation is taken as
 * read.
 */
export function useWindowFocused(): boolean {
  return useSyncExternalStore(subscribeToWindowFocused, isWindowFocused, () => true);
}

const CONVERSATION_ROUTE = /^\/(?:messages|servers\/\d+)\/(\d+)\/?$/;

/**
 * The conversation open now (a DM, a group or a channel), from the address: that way it's
 * known without React and at the moment, also if a message arrives mid-navigation.
 */
export function openConversationId(): string | null {
  return CONVERSATION_ROUTE.exec(location.pathname)?.[1] ?? null;
}

function randomId(): string {
  return typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${String(Date.now())}-${String(Math.random())}`;
}

/** The channel the tabs of this browser talk on. */
export function tabLeaderChannel(
  open: (name: string) => TabLeaderChannel = (name) =>
    new BroadcastChannel(name) as unknown as TabLeaderChannel,
): TabLeaderChannel {
  return open('klang:tab-leader');
}

function createInBrowser(): TabLeaderElection {
  const channel = !desktop && typeof BroadcastChannel === 'function' ? tabLeaderChannel() : null;
  const election = createTabLeaderElection({
    channel,
    id: randomId(),
    now: Date.now,
    inFrontOnOpen: isWindowFocused(),
  });
  if (channel) {
    window.addEventListener('focus', election.cameToFront);
    document.addEventListener('visibilitychange', () => {
      if (isWindowFocused()) election.cameToFront();
    });
    // `pagehide` and not `beforeunload`: it also fires when closing the tab on mobile.
    window.addEventListener('pagehide', election.leave);
  }
  return election;
}

let inBrowser: TabLeaderElection | null = null;

/** Whether this tab is the one that sounds and notifies. They agree the first time it's asked. */
export function isTabLeader(): boolean {
  inBrowser ??= createInBrowser();
  return inBrowser.isTabLeader();
}

/**
 * Starts counting right away (when the app starts): if it waited for the first message, a tab
 * opened earlier wouldn't know about the others until then.
 */
export function prepareTabLeader(): void {
  inBrowser ??= createInBrowser();
}

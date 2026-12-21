/**
 * The web's adapter for @klang/client (docs/19, the shared code): what the client asks of the
 * place it runs in, with the browser's pieces. `fetch` with the session cookie, the
 * `WebSocket`, `localStorage`, `online`/`offline` and the tab's visibility. And the app's answers
 * when the account can't go on, and the API's error texts in the reader's language.
 *
 * It's set on evaluating this module, which lib/api.ts and lib/gateway.ts import first: nothing
 * talks to the API or the gateway before. The desktop app loads this web, so it's the same.
 */
import { configureClient, type ClientPlatform, type KeyValueStorage } from '@klang/client';

import { errorMessage, offlineMessage } from '../i18n/errors.js';

import { exitToSignIn, markDeletionPending, onAccountClosed } from './account.js';
import { API_URL, GATEWAY_URL } from './env.js';
import { markSanctioned } from './platform-moderation.js';

/** `localStorage`, or null without it (Node in the tests, a strict private window that throws). */
function localStorageOrNull(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function nothing(): void {
  // Nothing to stop listening to.
}

export const webPlatform: ClientPlatform = {
  apiUrl: API_URL,
  gatewayUrl: GATEWAY_URL,
  request: (url, init) => fetch(url, { ...init, credentials: 'include' }),
  openSocket: (url) => new WebSocket(url),
  get storage() {
    return localStorageOrNull();
  },
  isOnline: () =>
    typeof navigator !== 'undefined' && 'onLine' in navigator ? navigator.onLine : null,
  onNetworkChange: (listener) => {
    if (typeof window === 'undefined') return nothing;
    const online = (): void => {
      listener(true);
    };
    const offline = (): void => {
      listener(false);
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
    };
  },
  onForeground: (listener) => {
    if (typeof document === 'undefined') return nothing;
    const visible = (): void => {
      if (document.visibilityState === 'visible') listener();
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      document.removeEventListener('visibilitychange', visible);
    };
  },
};

// Each answer goes through an arrow: account.ts imports the API, so with the cycle its functions
// may not exist yet when this runs, and they're looked up when they're called.
configureClient({
  platform: webPlatform,
  errorText: (code, details) => errorMessage(code, details),
  offlineText: () => offlineMessage(),
  onAccountSanctioned: () => {
    markSanctioned();
  },
  onDeletionPending: (scheduledFor) => {
    markDeletionPending(scheduledFor);
  },
  onAccountClosed: () => {
    onAccountClosed();
  },
  onSessionRevoked: () => {
    exitToSignIn();
  },
});

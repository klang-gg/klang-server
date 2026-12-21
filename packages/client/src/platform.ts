/**
 * What the client needs from the place it runs in, and what each app puts there.
 *
 * `@klang/client` is the client's logic without a DOM (docs/19, the shared code): the gateway,
 * its store, the messages, the API and the call encryption. What the browser gives on the web
 * (`fetch` with the session cookie, `WebSocket`, `localStorage`, the tab's visibility, whether
 * there's network) a phone gives in other ways (a session header, MMKV, `AppState`, NetInfo).
 * So it comes in through this adapter, small and typed: each app writes its own and passes it
 * to `configureClient` before anything else runs.
 *
 * Timers (`setTimeout`), `crypto` (`getRandomValues`, `subtle`), `TextEncoder`/`TextDecoder`
 * and `atob`/`btoa` are taken from the global scope: the web has them, and the phone puts them
 * there (react-native-quick-crypto and the like) before loading this package.
 */

/** Stops listening. */
export type Unsubscribe = () => void;

/**
 * Small synchronous key-value storage: `localStorage` on the web, MMKV on the phone. It may
 * throw (a strict private window): whoever reads it here treats that as empty.
 */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A request to the API, already with its full URL. The body, if any, is JSON text. */
export interface PlatformRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** The little of a `fetch` response the API client reads. */
export interface PlatformResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** The `readyState` of an open socket, as in the WebSocket standard. */
export const SOCKET_OPEN = 1;

/** The little of a WebSocket the gateway client uses (the standard one fits as it is). */
export interface GatewaySocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { readonly code: number }) => void): void;
}

/** The adapter: what the client asks of the platform. */
export interface ClientPlatform {
  /** The API's origin, without a trailing slash (`https://api.klang.gg`). */
  readonly apiUrl: string;
  /** The gateway's URL, with its query (`wss://gateway.klang.gg/?v=1&encoding=json`). */
  readonly gatewayUrl: string;
  /**
   * Sends a request to the API **with the session**: the web, `fetch` with
   * `credentials: 'include'`; the phone, with its session header. Rejects only when it doesn't
   * arrive (no network); an error status is a response.
   */
  request(url: string, init: PlatformRequest): Promise<PlatformResponse>;
  /** Opens the gateway's socket. */
  openSocket(url: string): GatewaySocket;
  /** Where this device keeps small things (the device mark, the voice devices); null, nowhere. */
  readonly storage: KeyValueStorage | null;
  /** Whether there's network now; null if the platform doesn't know. */
  isOnline(): boolean | null;
  /** The network comes or goes: the web, `online`/`offline`; the phone, NetInfo. */
  onNetworkChange(listener: (online: boolean) => void): Unsubscribe;
  /** Back in front of the person: the web, the tab visible again; the phone, `AppState` active. */
  onForeground(listener: () => void): Unsubscribe;
}

/** What the app does when the account can't go on, and the texts of the API's errors. */
export interface ClientConfig {
  readonly platform: ClientPlatform;
  /** An API error's text, in the reader's language, by its `code` (and its `details`). */
  readonly errorText: (code: number, details: unknown) => string;
  /** The text for "the request didn't even arrive". */
  readonly offlineText: () => string;
  /** A sanction in force: the API refuses everything and the gateway closes (docs/18). */
  readonly onAccountSanctioned: () => void;
  /** The account has its deletion requested (phase 9): its screen, to recover it. */
  readonly onDeletionPending: (scheduledFor: string | null) => void;
  /** The account was deleted, or its deletion is due: back to the entrance. */
  readonly onAccountClosed: () => void;
  /** This session was closed from elsewhere (a password change): back to the entrance. */
  readonly onSessionRevoked: () => void;
}

let current: ClientConfig | null = null;

/** Sets the platform and the app's answers. Once, at startup, before anything talks to the API. */
export function configureClient(config: ClientConfig): void {
  current = config;
}

/** The configuration, or null if the app hasn't set it (the unit tests that don't need it). */
export function clientConfig(): ClientConfig | null {
  return current;
}

/** The configuration, for what can't work without it (the API, the gateway). */
export function requireClientConfig(): ClientConfig {
  if (current === null) {
    throw new Error('@klang/client: call configureClient() at startup, before using the client.');
  }
  return current;
}

/** This device's storage, or null without one (or without configuration, as in the tests). */
export function deviceStorage(): KeyValueStorage | null {
  return current?.platform.storage ?? null;
}

/** Reads a key; a storage that throws is like an empty one. */
export function readItem(
  storage: Pick<KeyValueStorage, 'getItem'> | null | undefined,
  key: string,
): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * A platform for the tests (platform.ts): sockets that frames and closes can be delivered to, a
 * network that can be turned off and on, and the app's answers recorded. For this package's
 * tests and for the apps' tests of their own wiring (the web's gateway effects). Never in an
 * app's runtime.
 */
import {
  configureClient,
  type ClientConfig,
  type ClientPlatform,
  type GatewaySocket,
  type Unsubscribe,
} from './platform.js';

type SocketListener = (event: { readonly data: unknown; readonly code: number }) => void;

/** A fake WebSocket to which frames and closes can be delivered. */
export class TestSocket implements GatewaySocket {
  /** Every socket opened since the last `useTestPlatform`, in order. */
  static all: TestSocket[] = [];
  readyState = 0;
  readonly sent: { op: number }[] = [];
  /** Each `close` call, with its code and reason. */
  readonly closes: (readonly [number | undefined, string | undefined])[] = [];
  /** Whether the "server" answers each heartbeat. */
  answers = true;
  private readonly listeners = new Map<string, SocketListener[]>();

  constructor(readonly url: string) {
    TestSocket.all.push(this);
  }

  addEventListener(type: 'message' | 'close', listener: SocketListener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(text: string): void {
    const frame = JSON.parse(text) as { op: number };
    this.sent.push(frame);
    if (frame.op === 1 && this.answers) this.receive({ op: 11 });
  }

  close(code?: number, reason?: string): void {
    this.closes.push([code, reason]);
  }

  receive(frame: unknown): void {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: JSON.stringify(frame), code: 0 });
    }
  }

  fireClose(code: number): void {
    for (const listener of this.listeners.get('close') ?? []) listener({ data: null, code });
  }

  heartbeats(): number {
    return this.sent.filter((frame) => frame.op === 1).length;
  }

  /** Open and with its HELLO, as when really connecting. */
  hello(heartbeatInterval = 41_250): void {
    this.readyState = 1;
    this.receive({ op: 10, d: { heartbeatInterval, sessionId: 's' } });
  }
}

export interface TestPlatform {
  readonly platform: ClientPlatform;
  /** The network comes or goes, as the browser's `online`/`offline` say. */
  readonly setOnline: (online: boolean) => void;
  /** Back in front of the person (the tab visible again). */
  readonly foreground: () => void;
  /** What the app was told, in order (`sanctioned`, `closed`, `revoked`, `deletion`). */
  readonly told: string[];
}

/**
 * Configures the client with a test platform and returns its handles. The sockets are
 * `TestSocket`s (the list starts empty); the API isn't reachable unless `request` is given.
 */
export function useTestPlatform(overrides: Partial<ClientPlatform> = {}): TestPlatform {
  TestSocket.all = [];
  const network = new Set<(online: boolean) => void>();
  const foreground = new Set<() => void>();
  let online: boolean | null = null;
  const told: string[] = [];
  const listen = <T>(set: Set<T>, listener: T): Unsubscribe => {
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  };

  const platform: ClientPlatform = {
    apiUrl: 'http://api.test',
    gatewayUrl: 'ws://gateway.test/?v=1&encoding=json',
    request: () => Promise.reject(new Error('no API in this test')),
    openSocket: (url) => new TestSocket(url),
    storage: null,
    isOnline: () => online,
    onNetworkChange: (listener) => listen(network, listener),
    onForeground: (listener) => listen(foreground, listener),
    ...overrides,
  };
  const config: ClientConfig = {
    platform,
    errorText: (code) => `error ${String(code)}`,
    offlineText: () => 'offline',
    onAccountSanctioned: () => told.push('sanctioned'),
    onDeletionPending: () => told.push('deletion'),
    onAccountClosed: () => told.push('closed'),
    onSessionRevoked: () => told.push('revoked'),
  };
  configureClient(config);

  return {
    platform,
    told,
    setOnline: (value) => {
      online = value;
      for (const listener of network) listener(value);
    },
    foreground: () => {
      for (const listener of foreground) listener();
    },
  };
}

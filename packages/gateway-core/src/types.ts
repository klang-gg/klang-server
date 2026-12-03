/**
 * What gateway-core needs from the process that uses it. Each gateway (people's and bots')
 * has its own logger, its own Valkey connections and its own Postgres pool, and passes them
 * in: this package keeps no connection or configuration of its own.
 */

/** Enough of pino's `Logger` for what the core logs. */
export interface CoreLogger {
  warn(details: object, message: string): void;
}

/**
 * A Valkey connection in subscribe mode (iovalkey's `Valkey`). It only subscribes,
 * unsubscribes and listens: a subscribed connection accepts no other command, which is why
 * every gateway keeps two (apps/gateway/src/valkey.ts).
 */
export interface Subscriber {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

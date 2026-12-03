/**
 * @klang/gateway-core: what the people's gateway (apps/gateway) and the bots' one
 * (apps/bot-gateway, docs/12, 12.3) share, so that both decide the same about who sees what.
 *
 * - each member's view of a server, loaded in bulk and rebuilt after a change (views.ts);
 * - the permissions cache in memory, with its invalidation through `perms:invalidate`
 *   (permissions.ts);
 * - which local sessions listen to `guild:{id}` and `user:{id}`, and the subscription
 *   (subscriptions.ts), and how an event published there is read (envelope.ts);
 * - the resume buffer in Valkey and the owner of each session (resume-buffer.ts);
 * - the frames, the event queue and the end of the timeouts;
 * - how long a handshake takes, by phase, for `/metrics` and the `ready timing` line (timings.ts).
 *
 * It's a server package: it may use @klang/db, @klang/protocol and @klang/shared, never
 * apps/. It keeps no connection or configuration: each process creates its own instances with
 * its Postgres pool, its Valkey connections and its logger (`create…`).
 */
export * from './envelope.js';
export * from './frames.js';
export * from './permissions.js';
export * from './resume-buffer.js';
export * from './serial-queue.js';
export * from './subscriptions.js';
export * from './timeouts.js';
export * from './timings.js';
export * from './types.js';
export * from './views.js';

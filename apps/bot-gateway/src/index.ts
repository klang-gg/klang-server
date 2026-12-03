/**
 * The bot gateway (Klang 0.0.25): a process of its own, with uWebSockets.js, for the bots written
 * for Discord's API (docs/01, bots and the public API; docs/03, the bot gateway). Separate from
 * the people's gateway, which doesn't change: they scale differently, and the bots can't make the
 * app slower.
 *
 * It listens on `BOT_GATEWAY_PORT` (3003 by default), answers `/health`, serves `/metrics` on its
 * own port if `BOT_GATEWAY_METRICS_PORT` is set, and on SIGINT and SIGTERM sends every bot
 * `RECONNECT` so it resumes on the next instance.
 */
import { API_VERSION } from '@klang/bot-api';
import { App, us_listen_socket_close, type us_listen_socket } from 'uWebSockets.js';

import { env } from './env.js';
import { createBotGateway } from './gateway.js';
import { logger } from './logger.js';
import * as metrics from './metrics.js';
import { captureError, initSentry } from './sentry.js';
import { startServer } from './server.js';
import { closeValkey } from './valkey.js';

await initSentry();

/** The net for whatever escapes its own `.catch`: logged and reported, and the process goes on. */
process.on('unhandledRejection', (reason: unknown) => {
  logger.error({ err: reason }, 'unhandled rejection');
  captureError(reason, 'unhandled');
});

const publicUrl = env.BOT_GATEWAY_PUBLIC_URL ?? `ws://localhost:${String(env.BOT_GATEWAY_PORT)}`;
const gateway = createBotGateway({ publicUrl });
await gateway.listen();

const server = await startServer({
  host: env.BOT_GATEWAY_HOST,
  port: env.BOT_GATEWAY_PORT,
  websocket: gateway.websocket,
}).catch((error: unknown) => {
  logger.error({ err: error, port: env.BOT_GATEWAY_PORT }, 'the bot gateway could not listen');
  process.exit(1);
});
logger.info(
  { host: env.BOT_GATEWAY_HOST, port: server.port, apiVersion: API_VERSION, publicUrl },
  'bot gateway listening',
);

/** `/metrics` on its own port, never on the public one (docs/09), as the people's gateway. */
let metricsSocket: us_listen_socket | null = null;
const metricsPort = env.BOT_GATEWAY_METRICS_PORT;
if (metricsPort !== undefined) {
  App()
    .get('/metrics', (res) => {
      res.writeHeader('content-type', 'text/plain; version=0.0.4').end(metrics.render());
    })
    .any('/*', (res) => {
      res.writeStatus('404 Not Found').end();
    })
    .listen(env.BOT_GATEWAY_METRICS_HOST, metricsPort, (token) => {
      if (!token) {
        logger.error({ port: metricsPort }, 'the metrics port could not listen');
        process.exit(1);
      }
      metricsSocket = token;
    });
}

let closing = false;
const close = (signal: NodeJS.Signals): void => {
  if (closing) return;
  closing = true;
  logger.info({ signal }, 'closing the bot gateway');
  server.close();
  if (metricsSocket) us_listen_socket_close(metricsSocket);
  metricsSocket = null;
  void gateway
    .shutdown()
    .then(() => closeValkey())
    .catch((error: unknown) => {
      logger.error({ err: error }, 'failed to close cleanly');
    })
    .finally(() => {
      process.exit(0);
    });
};

process.on('SIGINT', close);
process.on('SIGTERM', close);

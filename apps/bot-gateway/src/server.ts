/**
 * Where the bot gateway listens (Klang 0.0.25, docs/03 "El gateway de bots"): `/health`, which
 * is what the hosting platform checks when deploying, the WebSocket upgrade on any other path
 * (gateway.ts brings its behaviour), and a 404 for the rest. Without permessage-deflate: bots
 * compress with `zlib-stream` or `zstd-stream` (compression.ts).
 */
import {
  App,
  us_listen_socket_close,
  us_socket_local_port,
  type TemplatedApp,
  type WebSocketBehavior,
  type us_listen_socket,
} from 'uWebSockets.js';

export interface BotGatewayServer {
  /** The port it listens on: the one asked for, or the one the system gave for `0`. */
  readonly port: number;
  /** Stops listening. Idempotent. */
  close(): void;
}

function routes<UserData>(websocket?: WebSocketBehavior<UserData>): TemplatedApp {
  const app = App().get('/health', (res) => {
    res.writeHeader('content-type', 'application/json').end('{"status":"ok"}');
  });
  if (websocket !== undefined) app.ws<UserData>('/*', websocket);
  return app.any('/*', (res) => {
    res.writeStatus('404 Not Found').end();
  });
}

/** Starts listening on `host:port` (`0`: any free port). Rejects if the port can't be taken. */
export function startServer<UserData = unknown>(options: {
  host: string;
  port: number;
  websocket?: WebSocketBehavior<UserData>;
}): Promise<BotGatewayServer> {
  return new Promise((resolve, reject) => {
    const app = routes(options.websocket);
    app.listen(options.host, options.port, (token: us_listen_socket | false) => {
      if (!token) {
        reject(new Error(`the bot gateway could not listen on port ${String(options.port)}`));
        return;
      }
      let socket: us_listen_socket | null = token;
      resolve({
        port: us_socket_local_port(token),
        close: () => {
          if (socket) us_listen_socket_close(socket);
          socket = null;
        },
      });
    });
  });
}

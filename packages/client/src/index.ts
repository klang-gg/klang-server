/**
 * @klang/client: the client's logic without a DOM, shared by the web and the phone (docs/19,
 * the shared code). The root holds the adapter each app sets at startup; the rest is imported
 * by module (`@klang/client/gateway`, `@klang/client/gateway-store`, `@klang/client/messages`…)
 * so each bundle takes only what it uses.
 */
export {
  SOCKET_OPEN,
  configureClient,
  type ClientConfig,
  type ClientPlatform,
  type GatewaySocket,
  type KeyValueStorage,
  type PlatformRequest,
  type PlatformResponse,
  type Unsubscribe,
} from './platform.js';
